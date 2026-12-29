"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu, LogOut, ChevronRight } from "lucide-react";
import { Sidebar } from "./Sidebar";
import { NotificationsBell } from "./NotificationsBell";
import { ThemeToggle } from "./ThemeToggle";
import { logoutAction } from "@/lib/auth/actions";
import type { Role } from "@/lib/permissions";
import { useFreshness } from "@/lib/realtime";
import { endAccountSession } from "@/lib/account-session";

const CRUMB_LABELS: Record<string, string> = {
  orders: "Orders",
  new: "Punch Order",
  settings: "Settings",
  data: "Data management",
  activity: "Activity log",
  inventory: "Inventory",
  "inventory-settings": "Inventory settings",
  "inventory-archive": "Archive",
  "inventory-import": "Import from document",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function Breadcrumbs() {
  // "/dashboard" itself only redirects to /dashboard/orders, so it isn't a crumb.
  const parts = usePathname().split("/").filter(Boolean).slice(1);
  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[13px]">
      {parts.map((p, i) => {
        const href = "/dashboard/" + parts.slice(0, i + 1).join("/");
        const isLast = i === parts.length - 1;
        const label = CRUMB_LABELS[p] ?? (UUID.test(p) ? "Order" : p);
        return (
          <span key={href} className="flex min-w-0 items-center gap-1.5">
            {i > 0 && <ChevronRight size={13} className="shrink-0 text-text-tertiary" />}
            {isLast ? (
              <span aria-current="page" className="truncate font-medium text-text">
                {label}
              </span>
            ) : (
              <Link href={href} prefetch={false} className="text-text-secondary hover:text-text">
                {label}
              </Link>
            )}
          </span>
        );
      })}
    </nav>
  );
}

export function Shell({
  role,
  name,
  caption,
  userId,
  initialUnread,
  stamp,
  children,
}: {
  role: Role;
  name: string;
  caption?: string;
  userId: string;
  initialUnread: number;
  /** new with every server render of the layout */
  stamp: string;
  children: React.ReactNode;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  // data read again after a while away, on resume and after a lost connection
  useFreshness();

  // Signing out is a soft navigation: the tab's memory outlives it. Whatever
  // this account read must not be there for the next one.
  useEffect(() => () => endAccountSession(), []);

  return (
    <div className="flex min-h-screen bg-bg">
      <Sidebar
        role={role}
        name={name}
        caption={caption}
        mobileOpen={mobileOpen}
        onClose={() => setMobileOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-bg/80 px-4 backdrop-blur">
          <button
            onClick={() => setMobileOpen(true)}
            className="nr-interactive inline-flex size-8 items-center justify-center rounded-lg text-text-secondary hover:bg-overlay/[0.06] md:hidden"
            aria-label="Open menu"
          >
            <Menu size={16} />
          </button>
          <Breadcrumbs />
          <div className="ml-auto flex items-center gap-1.5">
            <ThemeToggle />
            <NotificationsBell userId={userId} initialUnread={initialUnread} stamp={stamp} />
            <form action={logoutAction}>
              <button
                type="submit"
                className="nr-interactive inline-flex size-8 items-center justify-center rounded-lg text-text-secondary hover:bg-overlay/[0.06] hover:text-text"
                aria-label="Sign out"
                title="Sign out"
              >
                <LogOut size={15} />
              </button>
            </form>
          </div>
        </header>

        <main className="flex flex-1 px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
