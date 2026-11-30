"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef } from "react";
import type { IconName } from "@/components/Icon";
import { ThemeToggle } from "@/components/ThemeToggle";
import { SignOut } from "@/components/SignOut";
import { VerispendWordmark } from "@/components/VerispendLogo";
import { PRODUCT_NAME } from "@/lib/brand";

export type NavItem = {
  href: string;
  label: string;
  /** Kept on the item for callers that still pass one; the design's sidebar is text-only. */
  icon?: IconName;
  /** Light only on this exact path. Without it, a "/" item would light on
      every page in the app, since every path begins with a slash. */
  exact?: boolean;
  /** Match a different prefix than `href` (the board editor keeps Board lit). */
  match?: string;
  /** A red dot: this destination needs attention. */
  warn?: boolean;
};

/** One group of the sidebar: an optional mono heading over its links. */
export type NavGroup = { heading?: string; items: NavItem[] };

/**
 * The sidebar, as the Verispend design draws it.
 *
 * Top to bottom: the product's wordmark; the agency (or client) the page
 * belongs to; the destinations in groups, each with a mono heading where the
 * design has one ("Agency setup", the client's name); and the person signed
 * in, with the theme switch and Sign out, pinned to the bottom.
 *
 * Below `lg` the column lies down into a horizontal strip that scrolls: the
 * headings drop out and every link sits in one row, and the session controls
 * ride up beside the wordmark, because the bottom block is hidden at that width
 * and a phone must still be able to sign out.
 *
 * The current page is worked out here, from the path, because a server
 * component has no pathname to compare against.
 */
export function SideNav({
  brandMark,
  brandName,
  brandHref = "/",
  groups,
  personName,
  roleLabel,
  action,
}: {
  /** The context block's tile: the agency's initials. Omit with `brandName`. */
  brandMark?: string;
  /** The agency (or client) this page belongs to. Omitted, no context block. */
  brandName?: string | null;
  brandHref?: string;
  groups: NavGroup[];
  /** The signed-in person's name, from `users.name` (the session carries none). */
  personName?: string | null;
  roleLabel?: string | null;
  action?: React.ReactNode;
}) {
  const pathname = usePathname();
  const isActive = (item: NavItem) => {
    const target = item.match ?? item.href;
    return item.exact ? pathname === target : pathname === target || pathname.startsWith(`${target}/`);
  };
  /** Prefix for the group headings' ids, which name their lists. */
  const groupId = useId();

  /*
   * Below `lg` the links lie in one strip that scrolls sideways, with nothing
   * on screen saying so. On a client's page the agency's links come first,
   * so the current page sat 500px or more off a phone's screen. Bring it into
   * view, as the dashboard tabs do.
   *
   * `scrollLeft` on the strip, not `scrollIntoView` on the link: that walks
   * every scrollable ancestor and would jump the page too. The offset comes
   * from the two boxes, because the strip is not the link's offsetParent.
   * Instant on purpose: this runs as the page appears.
   */
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    // At `lg` and up the strip is a column, and nothing scrolls sideways.
    if (!el || el.scrollWidth <= el.clientWidth) return;
    const active = el.querySelector<HTMLElement>('[aria-current="page"]');
    if (!active) return;
    const a = active.getBoundingClientRect();
    const left = a.left - el.getBoundingClientRect().left + el.scrollLeft;
    el.scrollLeft = Math.max(0, left - (el.clientWidth - a.width) / 2);
  }, [pathname]);

  return (
    <nav
      aria-label="Main"
      className="sidenav flex shrink-0 flex-col gap-3 px-3 py-3 lg:sticky lg:top-0 lg:h-screen lg:w-[244px] lg:gap-5 lg:overflow-y-auto lg:px-3.5 lg:py-5"
    >
      <div className="flex items-center gap-2 px-1.5">
        <Link href="/" className="flex min-w-0 flex-1 items-center" aria-label={`${PRODUCT_NAME}, all clients`}>
          <VerispendWordmark />
        </Link>
        <div className="flex items-center gap-2 lg:hidden">
          <Session />
        </div>
      </div>

      {brandName && (
        <Link
          href={brandHref}
          className="hidden min-h-[44px] items-center gap-2.5 rounded-[var(--radius)] border px-2.5 py-2 text-[14px] font-medium transition-colors hover:bg-[var(--surface-1)] lg:flex"
          style={{ borderColor: "var(--border-control)", color: "var(--text-primary)" }}
        >
          <span
            aria-hidden="true"
            className="grid h-6 w-6 shrink-0 place-items-center rounded-[var(--radius-xs)] text-[11px] font-bold"
            style={{ background: "var(--border-strong)", color: "var(--text-primary)" }}
          >
            {brandMark}
          </span>
          <span className="truncate">{brandName}</span>
        </Link>
      )}

      <div ref={strip} className="flex flex-row gap-1 overflow-x-auto lg:flex-col lg:gap-5 lg:overflow-visible">
        {groups.map((group, g) => (
          /*
           * Keyed by position as well as heading: a client's heading is its
           * name, which can equal a fixed one ("Admin", "Agency setup").
           *
           * The heading names its list (`aria-labelledby`), so a screen reader
           * hears which links are the agency's and which are this client's.
           * It still does below `lg`, where the heading is hidden: a label
           * may point at an element that is not displayed.
           */
          <div key={`${g}:${group.heading ?? ""}`} className="flex shrink-0 flex-row gap-1 lg:flex-col lg:gap-0">
            {group.heading && (
              <p id={`${groupId}-g${g}`} className="sidenav-heading hidden truncate lg:block">
                {group.heading}
              </p>
            )}
            <ul
              aria-labelledby={group.heading ? `${groupId}-g${g}` : undefined}
              className="flex flex-row gap-1 lg:flex-col lg:gap-0.5"
            >
              {group.items.map((item) => (
                <li key={item.href} className="shrink-0 lg:w-full">
                  <Link
                    href={item.href}
                    aria-current={isActive(item) ? "page" : undefined}
                    className="sidenav-link"
                  >
                    <span className="truncate">{item.label}</span>
                    {item.warn && (
                      <span
                        role="img"
                        aria-label={`${item.label} needs attention`}
                        className="ml-auto h-2 w-2 shrink-0 rounded-full"
                        style={{ background: "var(--status-critical)" }}
                      />
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {/* Not hidden below `lg`: "Add client" is the one thing an operator opens
          this page to do, and a phone has the same reason to do it. */}
      {action && <div className="px-1.5">{action}</div>}

      <div
        className="mt-auto hidden flex-col gap-3 border-t pt-4 lg:flex"
        style={{ borderColor: "var(--border)" }}
      >
        {(personName || roleLabel) && (
          <div className="flex min-w-0 items-center gap-2.5 px-1.5">
            <span
              aria-hidden="true"
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[12px] font-semibold"
              style={{ background: "var(--surface-2)", color: "var(--text-primary)" }}
            >
              {initials(personName ?? roleLabel ?? "")}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {personName ?? roleLabel}
              </span>
              {personName && roleLabel && (
                <span className="block truncate text-[12px]" style={{ color: "var(--text-muted)" }}>
                  {roleLabel}
                </span>
              )}
            </span>
          </div>
        )}
        <div className="flex items-center gap-2 px-1.5">
          <Session />
        </div>
      </div>
    </nav>
  );
}

/** Up to two initials, from a name or an email's local part. */
function initials(name: string): string {
  const base = name.includes("@") ? name.split("@")[0].replace(/[._-]+/g, " ") : name;
  const parts = base.trim().split(/\s+/).filter(Boolean);
  const two = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? "").slice(0, 2);
  return two.toUpperCase() || "•";
}

/**
 * Defined once and placed twice — in the wordmark row below `lg`, in the
 * identity block above it — because exactly one of those two slots is ever
 * displayed. The hidden one is `display: none`, so it is out of the
 * accessibility tree too and a screen reader never meets two Sign out buttons.
 */
function Session() {
  return (
    <>
      <SignOut />
      <ThemeToggle />
    </>
  );
}
