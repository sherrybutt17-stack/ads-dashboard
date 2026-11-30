import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { PRODUCT_NAME } from "@/lib/brand";

/*
 * Inter (the interface) and JetBrains Mono (data: labels, numbers, pills), the
 * Verispend design's two faces.
 *
 * Loaded with `next/font/local` off the @fontsource-variable packages rather
 * than `next/font/google`, for two reasons that both bite at the wrong moment:
 * the Google loader fetches the file at BUILD time, so a build on a machine
 * without network access fails outright; and the PDF renderer must load fonts
 * from our own origin, never a Google host. These copies ship in node_modules,
 * are self-hosted, and are subset to latin.
 *
 * One variable file per face covers every weight the design uses.
 * `display: swap` paints in the fallback and re-renders rather than sitting
 * invisible.
 */
const inter = localFont({
  src: [
    {
      path: "../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
      style: "normal",
    },
    {
      path: "../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-italic.woff2",
      style: "italic",
    },
  ],
  weight: "100 900",
  variable: "--font-inter",
  display: "swap",
  fallback: ["-apple-system", "BlinkMacSystemFont", "Segoe UI", "system-ui", "sans-serif"],
});

const jetbrains = localFont({
  src: [
    {
      path: "../../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
      style: "normal",
    },
  ],
  weight: "100 800",
  variable: "--font-jetbrains",
  display: "swap",
  fallback: ["ui-monospace", "SF Mono", "Menlo", "monospace"],
});

export const metadata: Metadata = {
  /*
   * The product's name. /about and the legal pages set their own titles and
   * keep "Growth Guild" until Google approves the Google Ads connection, since
   * Google's reviewer checks those against the consent screen (`lib/brand.ts`).
   */
  title: PRODUCT_NAME,
  description: "Advertising and CRM reporting — ad spend joined to real pipeline outcomes",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`h-full ${inter.variable} ${jetbrains.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/*
          Apply the theme before first paint.

          Both themes ship, and the person chooses with the sun/moon button;
          the choice is stored and honoured here. With no stored choice the app
          opens in dark, the Verispend design's primary theme, rather than
          following the OS, so the look it opens with is the one that was
          designed. Documents (shared reports, boards, PDFs) are always light:
          they wear `.paper` whatever this says.

          Stamping before paint is what avoids the theme flash on every
          navigation, so this must stay a blocking inline script in <head>;
          moving it into a component or deferring it reintroduces the flash.
        */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('theme');document.documentElement.dataset.theme=(t==='light'||t==='dark')?t:'dark'}catch(e){document.documentElement.dataset.theme='dark'}`,
          }}
        />
      </head>
      {/*
        Suppressed for the same reason as <html>, but a different culprit:
        browser extensions inject attributes onto <body> before React
        hydrates — ColorZilla's `cz-shortcut-listen`, password managers,
        grammar checkers — and React reports each one as a hydration mismatch.
        Observed on /login as a red console error caused by nothing in this
        codebase. The flag covers attributes on this element only, so a real
        mismatch in the tree below still reports normally.
      */}
      <body className="flex min-h-full flex-col" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
