import { redirect } from "next/navigation";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { users as usersTable, type UserRole } from "@/db/schema";
import { getSessionUser, isAgencyOperator } from "@/lib/auth";
import { ROLE_INFO, effectivePlatformRole, isPlatformLogin, type PlatformRole } from "@/lib/platform-roles";
import { mayManagePlatformLogin, mayRunOwnAgency } from "@/lib/user-access";
import { listUsersForAgency } from "@/lib/users";
import { assignableRoles } from "@/lib/roles";
import { listClientsForSession } from "@/lib/clients";
import { UsersManager } from "@/components/UsersManager";
import { emailConfig, senderProblem } from "@/lib/reports/email";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { getAgencySettings } from "@/lib/branding-store";

export const dynamic = "force-dynamic";

const TEAM_LOGIN_ROLES: UserRole[] = ["superadmin", "staff"];

/**
 * Stored platform roles of the platform-team logins in one agency, by user id.
 * `listUsersForAgency` does not carry them, and only this page needs them.
 */
async function platformRolesIn(agencyId: string): Promise<Map<string, string | null>> {
  if (!agencyId) return new Map();
  const rows = await db
    .select({ id: usersTable.id, platformRole: usersTable.platformRole })
    .from(usersTable)
    .where(and(eq(usersTable.agencyId, agencyId), inArray(usersTable.role, TEAM_LOGIN_ROLES)));
  return new Map(rows.map((r) => [r.id, r.platformRole]));
}

export default async function UsersPage() {
  const session = await getSessionUser();
  if (!isAgencyOperator(session)) redirect("/");
  // Platform team: Growth Guild's own logins are for superadmins and admins.
  if (!mayRunOwnAgency(session)) redirect("/team");

  const [users, clientRows, agency, platformRoles] = await Promise.all([
    listUsersForAgency(session!.agencyId),
    listClientsForSession(session),
    // The sidebar wears the agency's own name, as on the client list —
    // without it this page alone read "Dashboard". Never throws.
    getAgencySettings(session!.agencyId),
    platformRolesIn(session!.agencyId),
  ]);

  // Said on the form before anyone presses Send, not discovered afterwards.
  const mail = emailConfig();
  const emailReady = Boolean(mail && !senderProblem(mail.from));
  const assignable = assignableRoles(session!.role);

  return (
    <AgencyShell session={session} brandName={agency.agencyName}>
      <main className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title="Users &amp; access"
          subtitle={`${users.length} ${users.length === 1 ? "person" : "people"} with a login`}
        />

        <UsersManager
          /*
           * 🔴 The form's options come from the SAME rule the API enforces.
           *
           * They used to be hardcoded to `["client", "staff"]`, which for an
           * agency operator meant the only non-client button was a role
           * `assignableRoles` forbids — so it 403'd every time — and the
           * `agency` role they ARE allowed to hand out could not be reached at
           * all. A form that offers a button which always fails is worse than
           * one that omits it.
           */
          assignable={assignable}
          currentUserId={session!.userId}
          emailReady={emailReady}
          users={users.map((u) => {
            /*
             * 🔴 A platform-team login is managed on the team ladder, not by
             * `assignableRoles` alone: the same two checks `requireUser` makes,
             * so a row only offers buttons the API would carry out.
             */
            const team = isPlatformLogin(u);
            const stored = platformRoles.get(u.id) ?? null;
            const teamRole = team
              ? effectivePlatformRole({ role: u.role, platformRole: stored as PlatformRole | null })
              : null;
            return {
              id: u.id,
              email: u.email,
              role: u.role,
              roleLabel: teamRole ? ROLE_INFO[teamRole].label : null,
              // A support agent sees only its assigned agencies: "All" would say otherwise.
              agenciesLabel: teamRole ? ROLE_INFO[teamRole].agencies : null,
              team,
              manageable:
                assignable.includes(u.role) &&
                (!team || mayManagePlatformLogin(session, { role: u.role, platformRole: stored })),
              name: u.name,
              status: u.status,
              pending: u.pending,
              lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
              createdAt: u.createdAt.toISOString(),
              clients: u.clients,
            };
          })}
          clients={clientRows
            .filter((c) => c.status !== "archived")
            .map((c) => ({ id: c.id, name: c.name, slug: c.slug }))}
        />
      </main>
    </AgencyShell>
  );
}
