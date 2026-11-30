"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import {
  PLATFORM_ROLES,
  ROLE_INFO,
  type Capability,
  type PlatformRole,
} from "@/lib/platform-roles";
import { UNKNOWN_ROLE_LABEL, type MemberStatus, type TeamAuditEntry, type TeamMember } from "@/lib/team-shared";
import { Modal, useIsHydrated } from "@/components/Modal";

type Tab = "team" | "roles" | "audit";

const STATUS: Record<MemberStatus, { label: string; tint: string }> = {
  active: { label: "Active", tint: "var(--status-good)" },
  needs_two_step: { label: "Needs two-step", tint: "var(--status-warning)" },
  invited: { label: "Invite sent", tint: "var(--text-muted)" },
  disabled: { label: "Disabled", tint: "var(--status-critical)" },
};

/** "Invite sent" only when the email really went out. */
function statusPill(m: TeamMember): { label: string; tint: string } {
  if (m.status === "invited" && m.inviteEmailed === false) {
    return { label: "Invite not emailed", tint: "var(--status-warning)" };
  }
  if (m.status === "invited" && m.inviteEmailed === null) return { label: "Invited", tint: "var(--text-muted)" };
  return STATUS[m.status];
}

const CAPABILITY_ROWS: { cap: Capability; label: string }[] = [
  { cap: "clients.view", label: "Open client dashboards" },
  { cap: "clients.edit", label: "Change connections, mappings and settings" },
  { cap: "integrations.view", label: "Integrations page" },
  { cap: "support.view", label: "Read support tickets" },
  { cap: "support.reply", label: "Reply to and close tickets" },
  { cap: "agencies.view", label: "Agencies page" },
  { cap: "audit.view", label: "Audit log" },
  { cap: "home.manage", label: "Growth Guild's own logins and settings" },
  { cap: "team.manage", label: "Invite and manage the team" },
];

const card: CSSProperties = {
  background: "var(--card-bg)",
  border: "1px solid var(--border)",
  boxShadow: "var(--shadow-card)",
};

export function TeamRoles({
  members,
  audit,
  agencies,
  canManage,
  assignable,
}: {
  members: TeamMember[];
  /** Null when the viewer's role can't read the audit log. */
  audit: TeamAuditEntry[] | null;
  agencies: { id: string; name: string }[];
  canManage: boolean;
  assignable: PlatformRole[];
}) {
  const [tab, setTab] = useState<Tab>("team");
  const [editing, setEditing] = useState<TeamMember | null>(null);
  const [inviting, setInviting] = useState(false);
  // Times are written in the viewer's own timezone, which the server can't know.
  const hydrated = useIsHydrated();

  const enabled = members.filter((m) => m.status !== "disabled");
  const invited = enabled.filter((m) => m.status === "invited").length;
  const withTwoStep = enabled.filter((m) => m.twoStep).length;
  const missing = enabled.length - withTwoStep;

  const tabs: { key: Tab; label: string }[] = [
    { key: "team", label: `Team · ${enabled.length}` },
    { key: "roles", label: "Roles & permissions" },
    ...(audit ? [{ key: "audit" as const, label: "Audit log" }] : []),
  ];

  return (
    <div>
      <div role="tablist" className="mb-5 flex flex-wrap gap-1" style={{ borderBottom: "1px solid var(--border)" }}>
        {tabs.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            className="-mb-px px-4 py-2.5 text-[14px] font-medium"
            style={
              tab === t.key
                ? { color: "var(--text-primary)", borderBottom: "2px solid var(--accent)" }
                : { color: "var(--text-muted)", borderBottom: "2px solid transparent" }
            }
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "team" && (
        <>
          <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Kpi
              label="Team members"
              value={String(enabled.length)}
              note={invited > 0 ? `${invited} invite${invited === 1 ? "" : "s"} waiting` : "No invites waiting"}
            />
            <Kpi
              label="Two-step sign-in"
              value={`${withTwoStep} / ${enabled.length}`}
              note={
                missing > 0
                  ? `Required for everyone: ${missing} still to sign in with a code`
                  : "Required for everyone: all set up"
              }
              tone={missing > 0 ? "warning" : undefined}
            />
          </div>

          <section className="rounded-[var(--radius-lg)]" style={card}>
            <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-4">
              <div>
                <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
                  Platform team
                </h2>
                <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
                  Each person has one role. Changes apply on their next click.
                </p>
              </div>
              {canManage && (
                <button
                  onClick={() => setInviting(true)}
                  className="btn-lime"
                >
                  Invite team member
                </button>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[880px] text-[13px]">
                <thead>
                  <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border)" }}>
                    <Th>Person</Th>
                    <Th>Role</Th>
                    <Th>Agencies</Th>
                    <Th>Two-step</Th>
                    <Th>Last active</Th>
                    <Th>Status</Th>
                    <Th>
                      <span className="sr-only">Manage</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => {
                    /*
                     * A disabled login reads quieter through its ink, not
                     * through opacity: opacity took the text under 4.5:1 and
                     * made the row's Manage button look disabled too.
                     */
                    const off = m.status === "disabled";
                    const ink = off ? "var(--text-muted)" : "var(--text-primary)";
                    const ink2 = off ? "var(--text-muted)" : "var(--text-secondary)";
                    const pill = statusPill(m);
                    return (
                      <tr key={m.id} style={{ borderBottom: "1px solid var(--border)" }}>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <span
                              aria-hidden
                              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold"
                              style={{ background: "var(--surface-app)", color: ink2, border: "1px solid var(--border)" }}
                            >
                              {initials(m.name ?? m.email)}
                            </span>
                            <span className="min-w-0">
                              <span className="block font-semibold" style={{ color: ink }}>
                                {m.name ?? m.email.split("@")[0]}
                                {m.isYou && (
                                  <span className="ml-1 font-normal" style={{ color: "var(--text-muted)" }}>
                                    (you)
                                  </span>
                                )}
                              </span>
                              <span className="block text-[12px]" style={{ color: "var(--text-muted)" }}>
                                {m.email}
                              </span>
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Pill
                            label={m.role ? ROLE_INFO[m.role].label : UNKNOWN_ROLE_LABEL}
                            tint={
                              off
                                ? "var(--text-muted)"
                                : m.role === null
                                  ? "var(--status-critical)"
                                  : m.role === "superadmin"
                                    ? "var(--accent)"
                                    : "var(--text-secondary)"
                            }
                          />
                        </td>
                        <td className="px-4 py-3" style={{ color: ink2 }}>
                          {m.role === null ? (
                            "None"
                          ) : ROLE_INFO[m.role].scope === "assigned" ? (
                            m.agencyCount === 0 ? (
                              <span style={{ color: off ? "var(--text-muted)" : "var(--status-warning)" }}>None assigned</span>
                            ) : (
                              // Names only reach a viewer who manages the team.
                              <span title={m.agencies?.map((a) => a.name).join(", ")}>{m.agencyCount} assigned</span>
                            )
                          ) : (
                            ROLE_INFO[m.role].agencies
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {m.twoStep ? (
                            <span style={{ color: off ? "var(--text-muted)" : "var(--status-good)" }}>On</span>
                          ) : m.status === "invited" ? (
                            <span style={{ color: "var(--text-muted)" }}>After sign-up</span>
                          ) : (
                            <span style={{ color: off ? "var(--text-muted)" : "var(--status-warning)" }}>At next sign-in</span>
                          )}
                        </td>
                        <td className="px-4 py-3 tabular-nums" style={{ color: ink2 }}>
                          {!hydrated
                            ? null
                            : m.status === "invited"
                              ? `Invited ${fmtDate(m.invitedAt)}`
                              : m.lastActiveAt
                                ? relative(m.lastActiveAt)
                                : "Never"}
                        </td>
                        <td className="px-4 py-3">
                          <Pill label={pill.label} tint={pill.tint} />
                        </td>
                        <td className="px-4 py-3 text-right">
                          {m.canManage && canManage && (
                            <button
                              onClick={() => setEditing(m)}
                              className="rounded-[var(--radius-sm)] px-3 py-1.5 text-[12.5px] font-medium"
                              style={{ border: "1px solid var(--border-strong)", color: "var(--text-primary)" }}
                            >
                              Manage
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {tab === "roles" && <RolesMatrix />}

      {tab === "audit" && audit && <AuditList entries={audit} hydrated={hydrated} />}

      {editing && (
        <MemberDialog
          member={editing}
          agencies={agencies}
          assignable={assignable}
          onClose={() => setEditing(null)}
        />
      )}
      {inviting && <InviteDialog agencies={agencies} assignable={assignable} onClose={() => setInviting(false)} />}
    </div>
  );
}

function RolesMatrix() {
  return (
    <section className="rounded-[var(--radius-lg)]" style={card}>
      <div className="px-5 pt-5 pb-4">
        <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
          What each role can do
        </h2>
        <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
          Enforced on every page and every change, not just hidden from the menu. Every role signs in with an emailed code; if that email can&apos;t be sent, the password alone works and the audit log says so.
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[980px] text-[13px]">
          <thead>
            <tr style={{ color: "var(--text-muted)", borderBottom: "1px solid var(--border)" }}>
              <Th>Permission</Th>
              {PLATFORM_ROLES.map((r) => (
                <Th key={r} center>
                  {ROLE_INFO[r].label}
                </Th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr style={{ borderBottom: "1px solid var(--border)" }}>
              <td className="px-4 py-3" style={{ color: "var(--text-secondary)" }}>
                Agencies
              </td>
              {PLATFORM_ROLES.map((r) => (
                <td key={r} className="px-3 py-3 text-center text-[12px]" style={{ color: "var(--text-secondary)" }}>
                  {ROLE_INFO[r].agencies}
                </td>
              ))}
            </tr>
            {CAPABILITY_ROWS.map((row) => (
              <tr key={row.cap} style={{ borderBottom: "1px solid var(--border)" }}>
                <td className="px-4 py-3" style={{ color: "var(--text-secondary)" }}>
                  {row.label}
                </td>
                {PLATFORM_ROLES.map((r) => {
                  const yes = ROLE_INFO[r].capabilities.includes(row.cap);
                  const limited = row.cap === "team.manage" && r === "admin";
                  /*
                   * The mark is drawn for the eye and spoken as a word: an
                   * aria-label on a bare span is not announced, so a screen
                   * reader read the whole matrix as blank. The note stays
                   * plain text, so it is read too ("Yes, below admin").
                   */
                  return (
                    <td key={r} className="px-3 py-3 text-center">
                      {yes ? (
                        <>
                          <span aria-hidden style={{ color: "var(--status-good)" }}>✓</span>
                          <span className="sr-only">{limited ? "Yes, " : "Yes"}</span>
                          {limited && (
                            <span className="ml-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                              below admin
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          <span aria-hidden style={{ color: "var(--text-muted)" }}>–</span>
                          <span className="sr-only">No</span>
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="grid grid-cols-1 gap-3 px-5 py-5 sm:grid-cols-2 lg:grid-cols-3">
        {PLATFORM_ROLES.map((r) => (
          <li key={r} className="rounded-[var(--radius)] p-3" style={{ border: "1px solid var(--border)" }}>
            <div className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
              {ROLE_INFO[r].label}
            </div>
            <p className="mt-1 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
              {ROLE_INFO[r].description}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AuditList({ entries, hydrated }: { entries: TeamAuditEntry[]; hydrated: boolean }) {
  return (
    <section className="rounded-[var(--radius-lg)]" style={card}>
      <div className="px-5 pt-5 pb-4">
        <h2 className="text-[17px] font-semibold" style={{ color: "var(--section-ink, var(--text-primary))" }}>
          Team activity
        </h2>
        <p className="mt-0.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>
          Sign-ins, sign-in codes and changes to the platform team, with who made each one. Newest first.
        </p>
      </div>
      {entries.length === 0 ? (
        <p className="px-5 pb-8 text-[13px]" style={{ color: "var(--text-muted)" }}>
          No team activity recorded yet.
        </p>
      ) : (
        <ul>
          {entries.map((e) => (
            <li
              key={e.id}
              className="grid grid-cols-1 gap-x-4 px-5 py-2.5 text-[13px] sm:grid-cols-[150px_minmax(0,1fr)_auto]"
              style={{ borderTop: "1px solid var(--border)" }}
            >
              <time dateTime={e.at} className="tabular-nums" style={{ color: "var(--text-muted)" }}>
                {hydrated
                  ? new Date(e.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
                  : null}
              </time>
              <span style={{ color: "var(--text-primary)" }}>
                {e.detail}
                {e.who && (
                  <span className="ml-2" style={{ color: "var(--text-muted)" }}>
                    {e.who}
                  </span>
                )}
              </span>
              <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                {e.ip ?? ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MemberDialog({
  member,
  agencies,
  assignable,
  onClose,
}: {
  member: TeamMember;
  agencies: { id: string; name: string }[];
  assignable: PlatformRole[];
  onClose: () => void;
}) {
  const router = useRouter();
  // Empty until one is picked, for a login whose stored role isn't known.
  const [role, setRole] = useState<PlatformRole | "">(member.role ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set((member.agencies ?? []).map((a) => a.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scoped = role !== "" && ROLE_INFO[role].scope === "assigned";

  async function save(change: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/team/${member.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
    }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    setBusy(false);
    if (!res?.ok) {
      setError(body?.error ?? "Could not save.");
      return;
    }
    onClose();
    router.refresh();
  }

  return (
    <Dialog title={`Manage ${member.name ?? member.email}`} onClose={onClose} busy={busy}>
      <RolePicker role={role} setRole={setRole} assignable={assignable} />
      {scoped && <AgencyPicker agencies={agencies} picked={picked} setPicked={setPicked} />}
      {error && (
        <p role="alert" className="mt-3 text-[13px]" style={{ color: "var(--status-critical)" }}>
          {error}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => save({ status: member.status === "disabled" ? "active" : "disabled" })}
          className="rounded-[var(--radius-sm)] px-3 py-2 text-[13px] font-medium disabled:opacity-60"
          style={{
            border: "1px solid var(--border-strong)",
            color: member.status === "disabled" ? "var(--text-primary)" : "var(--status-critical)",
          }}
        >
          {member.status === "disabled" ? "Re-enable login" : "Disable login"}
        </button>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-3 py-2 text-[13px] disabled:opacity-60"
            style={{ color: "var(--text-secondary)" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || role === "" || (scoped && picked.size === 0)}
            onClick={() => save({ platformRole: role, ...(scoped ? { agencyIds: [...picked] } : {}) })}
            className="btn-lime"
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function InviteDialog({
  agencies,
  assignable,
  onClose,
}: {
  agencies: { id: string; name: string }[];
  assignable: PlatformRole[];
  onClose: () => void;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<PlatformRole>(assignable.includes("support_agent") ? "support_agent" : assignable[0]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ emailed: boolean; url: string | null; problem: string | null } | null>(null);
  const scoped = ROLE_INFO[role].scope === "assigned";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch("/api/team", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, name: name || undefined, platformRole: role, ...(scoped ? { agencyIds: [...picked] } : {}) }),
    }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    setBusy(false);
    if (!res?.ok) {
      setError(body?.error ?? "Could not send the invite.");
      return;
    }
    setSent({ emailed: Boolean(body?.link?.emailed), url: body?.link?.url ?? null, problem: body?.link?.emailProblem ?? null });
    router.refresh();
  }

  if (sent) {
    return (
      <Dialog title={sent.emailed ? "Invite sent" : "Invite created: copy the link"} onClose={onClose}>
        <p className="text-[13.5px]" style={{ color: "var(--text-secondary)" }}>
          {sent.emailed
            ? `We emailed ${email} a link to set their password. They'll confirm a sign-in code on first login.`
            : `${sent.problem ?? "The email wasn't sent."} Copy the link below and send it to them yourself.`}
        </p>
        {!sent.emailed && sent.url && (
          <input readOnly value={sent.url} onFocus={(e) => e.currentTarget.select()} className="mt-3 w-full rounded-[var(--radius-sm)] px-3 py-2 text-[12.5px]" style={fieldStyle} />
        )}
        <div className="mt-5 flex justify-end">
          <button onClick={onClose} className="btn-lime">
            Done
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title="Invite team member" onClose={onClose} busy={busy}>
      <form onSubmit={submit}>
        <label className="block">
          <span className="mb-1 block text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>Email</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] outline-none" style={fieldStyle} />
        </label>
        <label className="mt-3 block">
          <span className="mb-1 block text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>Name (optional)</span>
          <input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} className="w-full rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] outline-none" style={fieldStyle} />
        </label>
        <RolePicker role={role} setRole={setRole} assignable={assignable} />
        {scoped && <AgencyPicker agencies={agencies} picked={picked} setPicked={setPicked} />}
        {error && (
          <p role="alert" className="mt-3 text-[13px]" style={{ color: "var(--status-critical)" }}>
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-3 py-2 text-[13px] disabled:opacity-60"
            style={{ color: "var(--text-secondary)" }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !email || (scoped && picked.size === 0)}
            className="btn-lime"
          >
            {busy ? "Sending…" : "Send invite"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const fieldStyle: CSSProperties = {
  border: "1px solid var(--border-strong)",
  background: "var(--surface-raised)",
  color: "var(--text-primary)",
};

function RolePicker({
  role,
  setRole,
  assignable,
}: {
  /** "" for a login whose stored role isn't known, until one is picked. */
  role: PlatformRole | "";
  setRole: (r: PlatformRole) => void;
  assignable: PlatformRole[];
}) {
  // The current role stays selectable even when the manager couldn't give it.
  const options = role === "" || assignable.includes(role) ? assignable : [role, ...assignable];
  return (
    <label className="mt-3 block">
      <span className="mb-1 block text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>Role</span>
      <select value={role} onChange={(e) => setRole(e.target.value as PlatformRole)} className="w-full rounded-[var(--radius-sm)] px-3 py-2 text-[13.5px] outline-none" style={fieldStyle}>
        {role === "" && (
          <option value="" disabled>
            Choose a role
          </option>
        )}
        {options.map((r) => (
          <option key={r} value={r}>
            {ROLE_INFO[r].label}
          </option>
        ))}
      </select>
      <span className="mt-1.5 block text-[12px]" style={{ color: "var(--text-muted)" }}>
        {role === "" ? "This login has a role we don't recognise, so it can't sign in. Choose one." : ROLE_INFO[role].description}
      </span>
    </label>
  );
}

function AgencyPicker({
  agencies,
  picked,
  setPicked,
}: {
  agencies: { id: string; name: string }[];
  picked: Set<string>;
  setPicked: (s: Set<string>) => void;
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => agencies.filter((a) => a.name.toLowerCase().includes(q.trim().toLowerCase())), [agencies, q]);
  return (
    <fieldset className="mt-3">
      <legend className="mb-1 text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>
        Agencies they can work in ({picked.size})
      </legend>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search agencies" className="mb-2 w-full rounded-[var(--radius-sm)] px-3 py-1.5 text-[13px] outline-none" style={fieldStyle} />
      <div className="max-h-[180px] overflow-y-auto rounded-[var(--radius-sm)] p-1" style={{ border: "1px solid var(--border)" }}>
        {shown.map((a) => (
          <label key={a.id} className="flex cursor-pointer items-center gap-2 rounded-[var(--radius-xs)] px-2 py-1.5 text-[13px] hover:bg-[var(--surface-app)]" style={{ color: "var(--text-primary)" }}>
            <input
              type="checkbox"
              checked={picked.has(a.id)}
              onChange={(e) => {
                const next = new Set(picked);
                if (e.target.checked) next.add(a.id);
                else next.delete(a.id);
                setPicked(next);
              }}
            />
            {a.name}
          </label>
        ))}
        {shown.length === 0 && <p className="px-2 py-1.5 text-[12.5px]" style={{ color: "var(--text-muted)" }}>No agencies match.</p>}
      </div>
    </fieldset>
  );
}

/**
 * The app's own Modal: portalled, focus-trapped, Escape and backdrop close.
 * `busy` holds it open while a save is in flight, so the answer isn't lost.
 */
function Dialog({
  title,
  onClose,
  busy = false,
  children,
}: {
  title: string;
  onClose: () => void;
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Modal open onClose={onClose} title={title} busy={busy}>
      {children}
    </Modal>
  );
}

function Kpi({ label, value, note, tone }: { label: string; value: string; note: string; tone?: "warning" }) {
  return (
    <div className="rounded-[var(--radius-lg)] p-4" style={card}>
      <div className="text-[11px] font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
        {label}
      </div>
      <div className="mt-3 text-[28px] leading-none font-semibold tracking-[-0.02em] tabular-nums" style={{ color: "var(--text-primary)" }}>
        {value}
      </div>
      <div className="mt-2 text-[12px]" style={{ color: tone === "warning" ? "var(--status-warning)" : "var(--text-muted)" }}>
        {note}
      </div>
    </div>
  );
}

function Th({ children, center }: { children: React.ReactNode; center?: boolean }) {
  return (
    <th className={`px-4 py-2.5 text-[11px] font-semibold tracking-wider whitespace-nowrap uppercase ${center ? "text-center" : "text-left"}`}>
      {children}
    </th>
  );
}

function Pill({ label, tint }: { label: string; tint: string }) {
  return (
    <span
      className="tint-badge inline-flex rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-wide whitespace-nowrap uppercase"
      style={{ "--tint": tint } as CSSProperties}
    >
      {label}
    </span>
  );
}

function initials(s: string): string {
  const parts = s.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function relative(iso: string): string {
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 2) return "Now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return "Yesterday";
  if (d < 30) return `${d} days ago`;
  return fmtDate(iso);
}
