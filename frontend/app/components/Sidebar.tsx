"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LogoutButton } from "./LogoutButton";
import { BrandLogo } from "./BrandLogo";

import { navActive, PRODUCT_LINKS } from "../lib/navigation";

export function Sidebar(
  { onNavigate, isAdmin = false }: { onNavigate?: () => void; isAdmin?: boolean },
) {
  const pathname = usePathname();

  return (
    <aside className="sidebar">
      <div className="brand">
        <BrandLogo variant="wordmark" mobileVariant="symbol" />
      </div>

      <nav className="nav-group" aria-label="Pantallas del producto">
        <span className="nav-group-label">Producto</span>
        {PRODUCT_LINKS.map((item) => {
          const active = navActive(pathname, item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={`nav-item${active ? " active" : ""}`}
            >
              <span className="nav-dot" />
              {item.label}
            </Link>
          );
        })}
      </nav>

      {isAdmin && (
        <nav className="nav-group" aria-label="Administración">
          <span className="nav-group-label">Equipo</span>
          <Link
            href="/dashboard/admin"
            onClick={onNavigate}
            aria-current={pathname === "/dashboard/admin" ? "page" : undefined}
            className={`nav-item${pathname === "/dashboard/admin" ? " active" : ""}`}
          >
            <span className="nav-dot" />
            Panel de administración
          </Link>
        </nav>
      )}

      <div className="sidebar-foot"><Link href="/dashboard/perfil" className="nav-item" onClick={onNavigate} aria-current={pathname === "/dashboard/perfil" ? "page" : undefined}>Mi perfil de jugador</Link>
        <Link
          href="/dashboard/configuracion"
          className="nav-item"
          onClick={onNavigate}
          aria-current={pathname === "/dashboard/configuracion"
            ? "page"
            : undefined}
        >
          Configuración de cuenta
        </Link>
        <LogoutButton />
      </div>
    </aside>
  );
}
