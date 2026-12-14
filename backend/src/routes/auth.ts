import { Hono } from "jsr:@hono/hono@^4.6.0";
import {
  deleteCookie,
  getCookie,
  setCookie,
} from "jsr:@hono/hono@^4.6.0/cookie";
import { eq, sql } from "npm:drizzle-orm@^0.36.0";
import { db } from "../db/client.ts";
import { playerProfiles, users } from "../db/schema.ts";
import { parsePreferences, ProfileValidationError } from "../player/profile.ts";
import { hashPassword, verifyPassword } from "../auth/password.ts";
import { signSessionToken, verifySessionToken } from "../auth/jwt.ts";
import { createAuthToken, consumeAuthToken } from "../auth/tokens.ts";
import { isAdminEmail } from "./admin.ts";
import {
  domainAcceptsMail,
  emailDomain,
  type MxResolver,
  normalizeEmail,
} from "../auth/email.ts";

const SESSION_COOKIE = "session";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 2;

export type AuthEmailDeps = {
  sendVerificationEmail: (to: string, token: string) => Promise<void>;
  sendPasswordResetEmail: (to: string, token: string) => Promise<void>;
  /** Injected in tests; defaults to a real MX lookup. */
  resolveMx?: MxResolver;
};

function isProduction(): boolean {
  return Deno.env.get("DENO_ENV") === "production";
}

export function createAuthRoutes(deps: AuthEmailDeps): Hono {
  const auth = new Hono();

  auth.post("/register", async (c) => {
    const input = await c.req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) return c.json({ error: "Los datos de registro no son válidos." }, 400);
    const { email: rawEmail, password, playerProfile } = input as {
      email?: string;
      password?: string;
      playerProfile?: unknown;
    };

    const email = typeof rawEmail === "string" ? normalizeEmail(rawEmail) : "";
    const domain = emailDomain(email);
    if (!domain) {
      return c.json(
        { error: "Ese correo no es válido. Revisa que esté bien escrito." },
        400,
      );
    }
    if (typeof password !== "string" || password.length < 8) {
      return c.json(
        { error: "La contraseña debe tener al menos 8 caracteres." },
        400,
      );
    }
    if (!(await domainAcceptsMail(domain, deps.resolveMx))) {
      return c.json(
        {
          error:
            `El dominio «${domain}» no puede recibir correos. Revisa que esté bien escrito.`,
        },
        400,
      );
    }

    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (existing) {
      return c.json({ error: "Ese email ya está registrado" }, 409);
    }

    let preferences;
    try { preferences = playerProfile === undefined ? null : parsePreferences(playerProfile); }
    catch (error) {
      if (error instanceof ProfileValidationError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const passwordHash = await hashPassword(password);
    const user = await db.transaction(async (tx) => {
      const [created] = await tx.insert(users).values({ email, passwordHash }).returning();
      if (preferences) await tx.insert(playerProfiles).values({ userId: created.id, ...preferences });
      return created;
    });

    const token = await createAuthToken(user.id, "email_verification");
    try {
      await deps.sendVerificationEmail(email, token);
    } catch (err) {
      console.error("Error enviando email de verificación:", err);
    }

    return c.json({ id: user.id, email: user.email }, 201);
  });

  auth.post("/login", async (c) => {
    const { email: rawEmail, password } = (await c.req.json()) as {
      email?: string;
      password?: string;
    };

    if (typeof rawEmail !== "string" || typeof password !== "string") {
      return c.json({ error: "Email y contraseña son requeridos" }, 400);
    }
    const email = normalizeEmail(rawEmail);

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return c.json({ error: "Credenciales inválidas" }, 401);
    }

    const token = await signSessionToken(user.id);
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: isProduction(),
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_MAX_AGE_SECONDS,
    });

    return c.json({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
    });
  });

  auth.post("/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  auth.get("/me", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const userId = token ? await verifySessionToken(token) : null;
    if (!userId) {
      return c.json({ error: "No autenticado" }, 401);
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) {
      return c.json({ error: "No autenticado" }, 401);
    }

    return c.json({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      legalNoticeAcceptedAt: user.legalNoticeAcceptedAt,
      isAdmin: isAdminEmail(user.email),
    });
  });

  // Riot's notice is shown once per account; the footer keeps it reachable.
  auth.post("/legal-notice", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const userId = token ? await verifySessionToken(token) : null;
    if (!userId) {
      return c.json({ error: "No autenticado" }, 401);
    }

    const [user] = await db
      .update(users)
      .set({
        legalNoticeAcceptedAt: sql`coalesce(${users.legalNoticeAcceptedAt}, now())`,
      })
      .where(eq(users.id, userId))
      .returning({ legalNoticeAcceptedAt: users.legalNoticeAcceptedAt });
    if (!user) {
      return c.json({ error: "No autenticado" }, 401);
    }
    return c.json(user);
  });

  auth.post("/verify-email", async (c) => {
    const { token } = (await c.req.json()) as { token?: string };
    if (typeof token !== "string") {
      return c.json({ error: "Token inválido o expirado" }, 400);
    }

    const userId = await consumeAuthToken(token, "email_verification");
    if (!userId) {
      return c.json({ error: "Token inválido o expirado" }, 400);
    }

    await db
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.id, userId));
    return c.json({ ok: true });
  });

  auth.post("/forgot-password", async (c) => {
    const { email: rawEmail } = (await c.req.json()) as { email?: string };
    if (typeof rawEmail === "string") {
      const email = normalizeEmail(rawEmail);
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (user) {
        const token = await createAuthToken(user.id, "password_reset");
        try {
          await deps.sendPasswordResetEmail(email, token);
        } catch (err) {
          console.error("Error enviando email de recuperación de contraseña:", err);
        }
      }
    }
    return c.json({ ok: true });
  });

  auth.post("/reset-password", async (c) => {
    const { token, newPassword } = (await c.req.json()) as {
      token?: string;
      newPassword?: string;
    };
    if (
      typeof token !== "string" ||
      typeof newPassword !== "string" ||
      newPassword.length < 8
    ) {
      return c.json({ error: "Datos inválidos" }, 400);
    }

    const userId = await consumeAuthToken(token, "password_reset");
    if (!userId) {
      return c.json({ error: "Token inválido o expirado" }, 400);
    }

    const passwordHash = await hashPassword(newPassword);
    await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
    return c.json({ ok: true });
  });

  return auth;
}
