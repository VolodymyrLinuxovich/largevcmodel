import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const googleFetch = vi.fn();
const rebuildSummary = vi.fn();
const recalculateStrength = vi.fn();

vi.mock("@/lib/google/api", () => ({
  googleFetch: (...args: unknown[]) => googleFetch(...args),
  getConnectedIntegration: async () => ({ id: "int-1", accountEmail: "me@vc.example", lastSyncedAt: null }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/domain/relationships", () => ({
  advanceLastInteraction: vi.fn(),
  rebuildContactInteractionSummary: (...args: unknown[]) => rebuildSummary(...args),
  recalculateRelationshipStrength: (...args: unknown[]) => recalculateStrength(...args),
}));
vi.mock("@/lib/domain/relationship-health-sync", () => ({ refreshRelationshipHealthAfterSync: vi.fn() }));

const { syncGoogleCalendar } = await import("@/lib/google/calendar");

const contact = { id: "ct-new", fullName: "Ada Founder", primaryEmail: "ada@startup.example" };

function prismaMock(existingEvent: { id: string; contactId: string | null } | null) {
  return {
    integration: { update: vi.fn() },
    contact: { findFirst: vi.fn(async () => contact), update: vi.fn() },
    calendarEvent: { findUnique: vi.fn(async () => existingEvent), upsert: vi.fn() },
    contactInteraction: { upsert: vi.fn(), deleteMany: vi.fn() },
    relationshipEdge: { upsert: vi.fn() },
  };
}

function interactionCountUpdate(prisma: ReturnType<typeof prismaMock>) {
  return prisma.contact.update.mock.calls[0][0].data.interactionCount;
}

describe("calendar sync interaction count", () => {
  beforeEach(() => {
    googleFetch.mockReset();
    rebuildSummary.mockReset();
    recalculateStrength.mockReset();
    googleFetch.mockResolvedValue({
      items: [
        {
          id: "g-1",
          summary: "Intro call",
          attendees: [{ email: "ada@startup.example" }],
          start: { dateTime: "2026-09-20T10:00:00Z" },
          end: { dateTime: "2026-09-20T10:30:00Z" },
        },
      ],
    });
  });

  it("counts a new event once", async () => {
    const prisma = prismaMock(null);

    await syncGoogleCalendar(prisma as unknown as PrismaClient, "user-1");

    expect(interactionCountUpdate(prisma)).toEqual({ increment: 1 });
    expect(rebuildSummary).toHaveBeenCalledWith(prisma, "user-1", []);
  });

  it("counts an existing event that is linked to the contact for the first time", async () => {
    const prisma = prismaMock({ id: "evt-row", contactId: null });

    await syncGoogleCalendar(prisma as unknown as PrismaClient, "user-1");

    expect(interactionCountUpdate(prisma)).toEqual({ increment: 1 });
  });

  it("does not count an event already linked to the same contact again", async () => {
    const prisma = prismaMock({ id: "evt-row", contactId: "ct-new" });

    await syncGoogleCalendar(prisma as unknown as PrismaClient, "user-1");

    expect(interactionCountUpdate(prisma)).toBeUndefined();
    expect(rebuildSummary).toHaveBeenCalledWith(prisma, "user-1", []);
  });

  it("counts the new contact and rebuilds the contact that lost the event", async () => {
    const prisma = prismaMock({ id: "evt-row", contactId: "ct-old" });

    await syncGoogleCalendar(prisma as unknown as PrismaClient, "user-1");

    expect(interactionCountUpdate(prisma)).toEqual({ increment: 1 });
    expect(rebuildSummary).toHaveBeenCalledWith(prisma, "user-1", ["ct-old"]);
    expect(recalculateStrength).toHaveBeenCalledWith(prisma, "user-1", "ct-old");
  });

  it("rebuilds the contact when an event no longer matches anyone", async () => {
    const prisma = prismaMock({ id: "evt-row", contactId: "ct-old" });
    prisma.contact.findFirst.mockResolvedValue(null as never);

    await syncGoogleCalendar(prisma as unknown as PrismaClient, "user-1");

    expect(prisma.contact.update).not.toHaveBeenCalled();
    expect(rebuildSummary).toHaveBeenCalledWith(prisma, "user-1", ["ct-old"]);
  });
});
