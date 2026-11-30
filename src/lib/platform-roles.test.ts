import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLATFORM_ROLES,
  ROLE_INFO,
  assignablePlatformRoles,
  effectivePlatformRole,
  isPlatformLogin,
  mayManageMember,
  platformAgencyScope,
  platformCan,
  platformMaySeeAgency,
  requestAllowedFor,
  underPath,
  type PlatformRole,
} from "@/lib/platform-roles";

const member = (platformRole: PlatformRole | null, platformAgencyIds: string[] = []) => ({
  role: "superadmin",
  platformRole,
  platformAgencyIds,
});

describe("effectivePlatformRole", () => {
  it("is null for agency and client logins", () => {
    expect(effectivePlatformRole({ role: "agency" })).toBeNull();
    expect(effectivePlatformRole({ role: "client" })).toBeNull();
    expect(effectivePlatformRole(null)).toBeNull();
  });
  it("reads a missing role as superadmin, so every existing superadmin keeps all of it", () => {
    expect(effectivePlatformRole(member(null))).toBe("superadmin");
    expect(effectivePlatformRole({ role: "superadmin" })).toBe("superadmin");
  });
  it("reads legacy staff as superadmin", () => {
    expect(effectivePlatformRole({ role: "staff" })).toBe("superadmin");
  });
  it("🔴 grants nothing for a stored value it doesn't know", () => {
    const garbage = { role: "superadmin", platformRole: "god" as PlatformRole };
    expect(effectivePlatformRole(garbage)).toBeNull();
    expect(platformCan(garbage, "clients.view")).toBe(false);
    expect(platformCan(garbage, "team.manage")).toBe(false);
    expect(platformAgencyScope(garbage)).toEqual([]);
    expect(platformMaySeeAgency(garbage, "a1")).toBe(false);
    // The old name for the top role is not silently honoured either.
    expect(effectivePlatformRole({ role: "superadmin", platformRole: "owner" as PlatformRole })).toBeNull();
  });
  it("there is no billing role any more", () => {
    expect((PLATFORM_ROLES as readonly string[]).includes("billing_finance")).toBe(false);
    for (const r of PLATFORM_ROLES) {
      expect((ROLE_INFO[r].capabilities as readonly string[]).includes("billing.view")).toBe(false);
    }
  });
});

describe("the database's copy of the role list", () => {
  it("🔴 the CHECK in migration 0037, schema.ts and the test harness lists exactly PLATFORM_ROLES", () => {
    const list = PLATFORM_ROLES.map((r) => `'${r}'`).join(", ");
    for (const file of [
      "drizzle/0037_platform_roles_two_step.sql",
      "src/db/schema.ts",
      "src/lib/metrics/__testdb__/harness.ts",
    ]) {
      const text = readFileSync(join(process.cwd(), file), "utf8").replace(/\s+/g, " ");
      expect(text, file).toContain(`IN (${list})`);
    }
  });
});

describe("agency scope", () => {
  it("assigned roles see only their agencies", () => {
    const s = member("support_agent", ["a1"]);
    expect(platformMaySeeAgency(s, "a1")).toBe(true);
    expect(platformMaySeeAgency(s, "a2")).toBe(false);
    expect(platformAgencyScope(s)).toEqual(["a1"]);
  });
  it("an assigned role with no agencies sees none", () => {
    expect(platformMaySeeAgency(member("onboarding_specialist"), "a1")).toBe(false);
    expect(platformAgencyScope(member("onboarding_specialist"))).toEqual([]);
  });
  it("all-agency roles see every agency", () => {
    for (const r of ["superadmin", "admin", "support_lead", "engineer"] as const) {
      expect(platformMaySeeAgency(member(r), "anything")).toBe(true);
      expect(platformAgencyScope(member(r))).toBe("all");
    }
  });
  it("non-platform logins are left to their own tenancy", () => {
    expect(platformAgencyScope({ role: "agency" })).toBeNull();
    expect(isPlatformLogin({ role: "agency" })).toBe(false);
    expect(isPlatformLogin({ role: "staff" })).toBe(true);
  });
});

describe("the team ladder", () => {
  it("a superadmin can give every role, an admin only below admin, others none", () => {
    expect(assignablePlatformRoles("superadmin")).toEqual([...PLATFORM_ROLES]);
    expect(assignablePlatformRoles("admin")).not.toContain("admin");
    expect(assignablePlatformRoles("admin")).not.toContain("superadmin");
    expect(assignablePlatformRoles("admin")).toEqual(["support_lead", "onboarding_specialist", "support_agent", "engineer"]);
    for (const r of ["support_lead", "onboarding_specialist", "support_agent", "engineer"] as const) {
      expect(assignablePlatformRoles(r)).toEqual([]);
    }
    expect(assignablePlatformRoles(null)).toEqual([]);
  });
  it("a superadmin manages other superadmins; an admin cannot manage an admin or a superadmin", () => {
    expect(mayManageMember("superadmin", "superadmin")).toBe(true);
    expect(mayManageMember("superadmin", "admin")).toBe(true);
    expect(mayManageMember("admin", "admin")).toBe(false);
    expect(mayManageMember("admin", "superadmin")).toBe(false);
    expect(mayManageMember("admin", "support_agent")).toBe(true);
  });
  it("only superadmin and admin manage the team and the home agency", () => {
    expect(PLATFORM_ROLES.filter((r) => platformCan(member(r), "team.manage"))).toEqual(["superadmin", "admin"]);
    expect(PLATFORM_ROLES.filter((r) => platformCan(member(r), "home.manage"))).toEqual(["superadmin", "admin"]);
  });
});

describe("underPath", () => {
  it("matches the route and routes under it, never a sibling that starts the same", () => {
    expect(underPath("/api/auth", "/api/auth")).toBe(true);
    expect(underPath("/api/auth/code", "/api/auth")).toBe(true);
    expect(underPath("/api/authority", "/api/auth")).toBe(false);
    expect(underPath("/api/users-export", "/api/users")).toBe(false);
  });
});

describe("requestAllowedFor", () => {
  it("leaves non-platform logins alone", () => {
    expect(requestAllowedFor({ role: "agency" }, "POST", "/api/clients/x/stages")).toBe(true);
    expect(requestAllowedFor({ role: "agency" }, "POST", "/api/clients")).toBe(true);
    expect(requestAllowedFor({ role: "client" }, "GET", "/api/users")).toBe(true);
  });
  it("🔴 refuses everything for a platform login with an unknown role", () => {
    const garbage = { role: "superadmin", platformRole: "god" as PlatformRole };
    expect(requestAllowedFor(garbage, "GET", "/c/x")).toBe(false);
    expect(requestAllowedFor(garbage, "POST", "/api/logout")).toBe(false);
  });
  it("read-only roles may not write to client data", () => {
    expect(requestAllowedFor(member("engineer"), "POST", "/api/clients/x/stages")).toBe(false);
    expect(requestAllowedFor(member("support_agent"), "PATCH", "/api/clients/x")).toBe(false);
    expect(requestAllowedFor(member("engineer"), "GET", "/api/clients/x")).toBe(true);
  });
  it("engineer cannot reply to tickets; a support agent can", () => {
    expect(requestAllowedFor(member("engineer"), "POST", "/api/support/t/messages")).toBe(false);
    expect(requestAllowedFor(member("support_agent"), "POST", "/api/support/t/messages")).toBe(true);
    expect(requestAllowedFor(member("support_agent"), "PATCH", "/api/support/t")).toBe(true);
  });
  it("everyone can sign in and out", () => {
    for (const r of PLATFORM_ROLES) {
      expect(requestAllowedFor(member(r), "POST", "/api/logout")).toBe(true);
      expect(requestAllowedFor(member(r), "POST", "/api/auth/code")).toBe(true);
    }
    // A sibling that only starts with "/api/auth" is not a sign-in route.
    expect(requestAllowedFor(member("engineer"), "POST", "/api/authorize-everything")).toBe(false);
  });
  it("🔴 connection flows write on a GET, so read-only roles can't start or finish one", () => {
    for (const p of ["/api/oauth/authorize", "/api/oauth/callback", "/api/oauth/meta/authorize", "/api/oauth/google/callback", "/api/oauth/tiktok/authorize"]) {
      expect(requestAllowedFor(member("engineer"), "GET", p)).toBe(false);
      expect(requestAllowedFor(member("support_agent"), "GET", p)).toBe(false);
      expect(requestAllowedFor(member("onboarding_specialist"), "GET", p)).toBe(true);
      expect(requestAllowedFor(member("superadmin"), "GET", p)).toBe(true);
    }
  });
  it("🔴 the home agency's logins, settings and new clients are for superadmins and admins only", () => {
    for (const r of ["support_lead", "onboarding_specialist", "support_agent", "engineer"] as const) {
      expect(requestAllowedFor(member(r), "GET", "/api/users")).toBe(false);
      expect(requestAllowedFor(member(r), "POST", "/api/users")).toBe(false);
      expect(requestAllowedFor(member(r), "PATCH", "/api/users/u1")).toBe(false);
      expect(requestAllowedFor(member(r), "PUT", "/api/agency/settings")).toBe(false);
      expect(requestAllowedFor(member(r), "DELETE", "/api/agency/email-domain")).toBe(false);
      expect(requestAllowedFor(member(r), "POST", "/api/agency/metrics")).toBe(false);
      expect(requestAllowedFor(member(r), "POST", "/api/clients")).toBe(false);
      // Reading the agency's logo and the client list stays open.
      expect(requestAllowedFor(member(r), "GET", "/api/agency/logo")).toBe(true);
      expect(requestAllowedFor(member(r), "GET", "/api/clients")).toBe(true);
    }
    for (const r of ["superadmin", "admin"] as const) {
      expect(requestAllowedFor(member(r), "GET", "/api/users")).toBe(true);
      expect(requestAllowedFor(member(r), "PUT", "/api/agency/settings")).toBe(true);
      expect(requestAllowedFor(member(r), "POST", "/api/clients")).toBe(true);
    }
  });
  it("editing roles pass client writes in scope (the scope itself is checked elsewhere)", () => {
    expect(requestAllowedFor(member("onboarding_specialist"), "POST", "/api/clients/x/stages")).toBe(true);
    expect(requestAllowedFor(member("support_lead"), "PUT", "/api/clients/x/tag-mapping")).toBe(true);
  });
  it("🔴 a percent-encoded path is judged as the router will read it", () => {
    // "/api/%75sers" is the Users route once decoded; "%61gency" is "agency"; "%6fauth" is "oauth".
    expect(requestAllowedFor(member("support_lead"), "GET", "/api/%75sers")).toBe(false);
    expect(requestAllowedFor(member("support_lead"), "PUT", "/api/%61gency/settings")).toBe(false);
    expect(requestAllowedFor(member("engineer"), "GET", "/api/%6fauth/authorize")).toBe(false);
    // Encoding can't reach what read-only roles are still allowed to do.
    expect(requestAllowedFor(member("engineer"), "POST", "/api/%61uth/code")).toBe(false);
    expect(requestAllowedFor(member("engineer"), "POST", "/api/%6cogout")).toBe(false);
    // A path that doesn't decode at all is refused.
    expect(requestAllowedFor(member("superadmin"), "GET", "/api/%E0%A4%A")).toBe(false);
    // Superadmins and ordinary encoded reads are unaffected.
    expect(requestAllowedFor(member("superadmin"), "GET", "/api/%75sers")).toBe(true);
    expect(requestAllowedFor(member("support_agent"), "GET", "/api/c/acme/creative/a%20b/thumb")).toBe(true);
  });

  it("🔴 a write that didn't come through the proxy is refused unless the role may write anything", () => {
    expect(requestAllowedFor(member("support_lead"), "POST", "")).toBe(false);
    expect(requestAllowedFor(member("engineer"), "POST", "")).toBe(false);
    expect(requestAllowedFor(member("superadmin"), "POST", "")).toBe(true);
    expect(requestAllowedFor(member("support_lead"), "GET", "")).toBe(true);
  });
});
