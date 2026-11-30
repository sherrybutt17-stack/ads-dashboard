import { redirect } from "next/navigation";
import { getSessionUser, isSuperadmin } from "@/lib/auth";
import { agencyOptions, listTeam, teamAudit } from "@/lib/team";
import { assignablePlatformRoles, effectivePlatformRole, platformCan } from "@/lib/platform-roles";
import { AgencyShell } from "@/components/AgencyShell";
import { PageTitle } from "@/components/PageTitle";
import { TeamRoles } from "@/components/TeamRoles";
import { PRODUCT_NAME } from "@/lib/brand";

export const dynamic = "force-dynamic";

/**
 * Team & roles — who at the platform can use the admin area, and what each
 * role can do. Every team member can read it; superadmins and admins change
 * it. Which agencies each member works in is sent to team managers only
 * (`listTeam` drops the names for everyone else).
 */
export default async function TeamPage() {
  const session = await getSessionUser();
  if (!isSuperadmin(session)) redirect("/");
  const manage = platformCan(session, "team.manage");

  const [members, audit, agencies] = await Promise.all([
    listTeam(session),
    platformCan(session, "audit.view") ? teamAudit() : Promise.resolve(null),
    manage ? agencyOptions() : Promise.resolve([]),
  ]);

  return (
    <AgencyShell session={session} brandName={`${PRODUCT_NAME} admin`}>
      <main className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <PageTitle
          title="Team & roles"
          subtitle="Who on the platform team can use this admin area, and what each role can do. Every personal login signs in with an emailed code."
        />
        <TeamRoles
          members={members}
          audit={audit}
          agencies={agencies}
          canManage={manage}
          assignable={assignablePlatformRoles(effectivePlatformRole(session))}
        />
      </main>
    </AgencyShell>
  );
}
