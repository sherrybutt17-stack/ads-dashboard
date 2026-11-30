"use client";

import Link from "next/link";
import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { safeNextPath } from "@/lib/safe-next";
import {
  AuthShell,
  AuthHeading,
  AuthField,
  AuthError,
} from "@/components/AuthShell";

/** The server's wait between code emails (`RESEND_COOLDOWN_MS` in `lib/two-step.ts`). */
const RESEND_COOLDOWN_S = 30;

/** "25s" while the wait is short, "14 min" when the server asks for longer. */
function waitLabel(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)} min`;
}

/** Seconds from a 429's Retry-After header, if it sent one. */
function retryAfterSeconds(res: Response): number | null {
  const s = Number(res.headers.get("Retry-After"));
  return Number.isFinite(s) && s > 0 ? Math.ceil(s) : null;
}

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  // Pre-filled after accepting an invite or a password link, which knows it.
  const prefilled = params.get("email") ?? "";
  const [email, setEmail] = useState(prefilled);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Step two: the password was right and a code was emailed.
  const [challenge, setChallenge] = useState<{ id: string; sentTo: string } | null>(null);
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  /** Seconds until "Send a new code" may be pressed again. */
  const [cooldown, setCooldown] = useState(0);
  /*
   * 🔴 Every request takes a number, and only the newest one's answer is used.
   * A slow "Send a new code" that lands after "Start over" must not put back a
   * sign-in the person has left, or swap in a challenge they never saw.
   */
  const latest = useRef(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  function finish(redirect: string | undefined) {
    // Only follow a same-origin path — never somewhere else, which would turn
    // sign-in into an open-redirect phishing hop. See `safeNextPath` for why
    // a pattern on the string was not enough.
    const safeNext = safeNextPath(params.get("next"), window.location.origin);
    router.push(safeNext || redirect || "/");
    router.refresh();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const mine = ++latest.current;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email || undefined, password }),
      });
      const body = await res.json().catch(() => null);
      if (mine !== latest.current) return;
      if (!res.ok) {
        throw new Error(body?.error ?? "Sign in failed");
      }
      if (body?.twoStep) {
        setChallenge({ id: body.challengeId, sentTo: body.sentTo });
        setCode("");
        // Over the email cap: no new email went out, the last one still works.
        setNotice(body.reused ? "We've already emailed you a code. Enter the newest one." : null);
        setCooldown(RESEND_COOLDOWN_S);
        setPassword("");
        setBusy(false);
        return;
      }
      finish(body?.redirect);
    } catch (err) {
      if (mine !== latest.current) return;
      setError(err instanceof Error ? err.message : "Login failed");
      setBusy(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    if (!challenge || busy || resending) return;
    const mine = ++latest.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/auth/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: challenge.id, code }),
      });
      const body = await res.json().catch(() => null);
      if (mine !== latest.current) return;
      if (!res.ok) {
        if (body?.restart) startOver(body?.error);
        else setError(body?.error ?? "That code didn't work.");
        setBusy(false);
        return;
      }
      finish(body?.redirect);
    } catch {
      if (mine !== latest.current) return;
      setError("Could not reach the server. Try again.");
      setBusy(false);
    }
  }

  async function resend() {
    if (!challenge || busy || resending || cooldown > 0) return;
    const mine = ++latest.current;
    setResending(true);
    setError(null);
    setNotice(null);
    let res: Response | null = null;
    let body: { challengeId?: string; sentTo?: string; error?: string; restart?: boolean } | null = null;
    try {
      res = await fetch("/api/auth/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: challenge.id, resend: true }),
      });
      body = await res.json().catch(() => null);
    } catch {
      res = null;
    }
    if (mine !== latest.current) return;
    setResending(false);
    if (!res) {
      setError("Could not reach the server. The last code we sent still works.");
      return;
    }
    if (!res.ok || !body?.challengeId) {
      if (body?.restart) {
        startOver(body.error);
        return;
      }
      // 🔴 The challenge stays: the code already sent still works.
      setError(body?.error ?? "Could not send a new code. The last code we sent still works.");
      // The server's wait: as it said on a 429, and the usual one after a send that failed.
      const wait = res.status === 429 ? retryAfterSeconds(res) : res.status === 503 ? RESEND_COOLDOWN_S : null;
      if (wait) setCooldown(wait);
      return;
    }
    const sentTo = body.sentTo ?? challenge.sentTo;
    setChallenge({ id: body.challengeId, sentTo });
    setCode("");
    setNotice(`We sent a new code to ${sentTo}.`);
    setCooldown(RESEND_COOLDOWN_S);
  }

  function startOver(message?: string) {
    // Anything still in flight answers a sign-in that no longer exists.
    latest.current++;
    setChallenge(null);
    setCode("");
    setNotice(null);
    setBusy(false);
    setResending(false);
    setCooldown(0);
    setError(message ?? null);
  }

  if (challenge) {
    return (
      <form onSubmit={submitCode}>
        <AuthHeading title="Check your email">
          We sent a 6-digit sign-in code to <strong>{challenge.sentTo}</strong>. It expires in 10 minutes.
        </AuthHeading>

        <AuthField
          label="Sign-in code"
          hint="Not getting it? Check spam, or ask whoever set up your login to check your email address."
          autoFocus
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ""))}
          placeholder="123456"
        />

        {/* Always in the page, so a screen reader hears each new code being sent. */}
        <p
          role="status"
          aria-live="polite"
          className={`text-[12.5px] ${notice ? "mt-3" : ""}`}
          style={{ color: "var(--text-secondary)" }}
        >
          {notice}
        </p>
        {error && <AuthError>{error}</AuthError>}

        <button
          type="submit"
          disabled={busy || resending || code.replace(/\s/g, "").length !== 6}
          className="btn-accent mt-5 w-full"
        >
          {busy ? "Checking…" : "Verify and sign in"}
        </button>

        <p className="mt-4 text-[12px]" style={{ color: "var(--text-secondary)" }}>
          <button
            type="button"
            onClick={resend}
            disabled={busy || resending || cooldown > 0}
            className="enabled:hover:underline disabled:opacity-50"
          >
            {resending
              ? "Sending…"
              : cooldown > 0
                ? `Send a new code in ${waitLabel(cooldown)}`
                : "Send a new code"}
          </button>
          {" · "}
          <button type="button" onClick={() => startOver()} className="hover:underline">
            Start over
          </button>
        </p>
      </form>
    );
  }

  return (
    <form onSubmit={submit}>
      <AuthHeading title="Sign in">
        Sign in with your email and password.
      </AuthHeading>

      <AuthField
        label="Email"
        type="email"
        autoFocus={!prefilled}
        autoComplete="username"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
      />

      <AuthField
        label="Password"
        type="password"
        // Straight to the password when the address came pre-filled.
        autoFocus={Boolean(prefilled)}
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />

      {error && <AuthError>{error}</AuthError>}

      <button
        type="submit"
        disabled={busy || !password}
        className="btn-accent mt-5 w-full"
      >
        {busy ? "Checking…" : "Sign in"}
      </button>

      <p
        className="mt-4 text-[12px]"
        style={{ color: "var(--text-secondary)" }}
      >
        <Link href="/forgot" className="hover:underline">
          Forgot your password?
        </Link>
        {" · "}
        <Link href="/signup" className="hover:underline">
          Create an agency
        </Link>
        {/*
          No hint about the shared admin password here. This page is public —
          it is where Google's OAuth reviewer lands from every "Sign in" link —
          and advertising that a shared credential exists, and how to use it,
          is a note for staff, not for every visitor. The blank-email sign-in
          itself is unchanged; SETUP.md documents it.
        */}
      </p>
    </form>
  );
}

export default function LoginPage() {
  return (
    <AuthShell>
      <Suspense fallback={<div className="skeleton h-64 w-full rounded-[var(--radius-lg)]" />}>
        <LoginForm />
      </Suspense>
    </AuthShell>
  );
}
