import { describe, expect, it } from "vitest";
import { activeNav, formatBadge, NAV_ITEMS, navLabel, parseRoute } from "./nav";

describe("routes", () => {
  it("keeps the existing hash routes and adds the new tabs", () => {
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("#/")).toEqual({ name: "home" });
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/approvals/")).toEqual({ name: "approvals" });
    expect(parseRoute("#/workflows")).toEqual({ name: "workflows" });
    expect(parseRoute("#/activity")).toEqual({ name: "activity" });
  });

  it("job deep links still work and unknown routes fall back to home", () => {
    expect(parseRoute("#/job/AAECAwQFBgcICQoLDA0ODw")).toEqual({ name: "job", jobId: "AAECAwQFBgcICQoLDA0ODw" });
    expect(parseRoute("#/job/short")).toEqual({ name: "home" });
    expect(parseRoute("#/job/<script>alert(1)</script>")).toEqual({ name: "home" });
    expect(parseRoute("#/nope")).toEqual({ name: "home" });
  });
});

describe("bottom navigation", () => {
  it("has the five tabs in order", () => {
    expect(NAV_ITEMS.map((i) => i.id)).toEqual(["home", "approvals", "workflows", "activity", "settings"]);
  });

  it("highlights Home on a job page", () => {
    expect(activeNav({ name: "job", jobId: "x".repeat(10) })).toBe("home");
    expect(activeNav({ name: "approvals" })).toBe("approvals");
  });

  it("formats badge counts", () => {
    expect(formatBadge(0)).toBe("");
    expect(formatBadge(-3)).toBe("");
    expect(formatBadge(Number.NaN)).toBe("");
    expect(formatBadge(1)).toBe("1");
    expect(formatBadge(9)).toBe("9");
    expect(formatBadge(10)).toBe("9+");
    expect(formatBadge(250)).toBe("9+");
  });

  it("announces waiting approvals for screen readers", () => {
    const approvals = NAV_ITEMS.find((i) => i.id === "approvals")!;
    const home = NAV_ITEMS.find((i) => i.id === "home")!;
    expect(navLabel(approvals, { approvals: 3 })).toBe("Approvals, 3 waiting");
    expect(navLabel(approvals, {})).toBe("Approvals");
    expect(navLabel(home, { approvals: 3 })).toBe("Home");
  });
});
