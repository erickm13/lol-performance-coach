import { assertEquals } from "jsr:@std/assert@^1.0.0";
import { isAdminEmail, maskEmail } from "../src/routes/admin.ts";

Deno.test("isAdminEmail matches ADMIN_EMAILS ignoring case and spaces", () => {
  Deno.env.set("ADMIN_EMAILS", " Coach@Diff.test , other@diff.test");
  try {
    assertEquals(isAdminEmail("coach@diff.test"), true);
    assertEquals(isAdminEmail("OTHER@diff.test "), true);
    assertEquals(isAdminEmail("player@diff.test"), false);
  } finally {
    Deno.env.delete("ADMIN_EMAILS");
  }
});

Deno.test("isAdminEmail denies everyone when ADMIN_EMAILS is unset", () => {
  Deno.env.delete("ADMIN_EMAILS");
  assertEquals(isAdminEmail("coach@diff.test"), false);
  assertEquals(isAdminEmail(""), false);
});

Deno.test("maskEmail keeps the domain and hides most of the local part", () => {
  assertEquals(maskEmail("player@diff.test"), "pl***@diff.test");
  assertEquals(maskEmail("broken"), "***");
});
