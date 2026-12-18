import "server-only";

import { ContactInteractionType, IntegrationService, Prisma, PrismaClient } from "@prisma/client";
import { googleFetch, getConnectedIntegration } from "./api";
import { audit } from "@/lib/audit";
import {
  advanceLastInteraction,
  rebuildContactInteractionSummary,
  recalculateRelationshipStrength,
} from "@/lib/domain/relationships";
import { refreshRelationshipHealthAfterSync } from "@/lib/domain/relationship-health-sync";

type CalendarEventsResponse = {
  nextPageToken?: string;
  items?: Array<{
    id: string;
    summary?: string;
    description?: string;
    location?: string;
    htmlLink?: string;
    hangoutLink?: string;
    conferenceData?: { entryPoints?: Array<{ uri?: string }> };
    attendees?: Array<{ email?: string; responseStatus?: string }>;
    start?: { dateTime?: string; date?: string };
    end?: { dateTime?: string; date?: string };
    status?: string;
  }>;
};

type FreeBusyResponse = {
  calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }>;
};

type CalendarInsertResponse = {
  id: string;
  htmlLink?: string;
  hangoutLink?: string;
  conferenceData?: { entryPoints?: Array<{ uri?: string }> };
};

function eventDate(value?: { dateTime?: string; date?: string }) {
  if (!value?.dateTime && !value?.date) return null;
  return new Date(value.dateTime ?? `${value.date}T00:00:00.000Z`);
}

type CalendarAttendee = NonNullable<NonNullable<CalendarEventsResponse["items"]>[number]["attendees"]>[number];

/** Attendee emails that may be credited with the meeting: someone who declined did not meet. */
export function meetingContactEmails(attendees: CalendarAttendee[] = []) {
  return attendees
    .filter((attendee) => attendee.email && attendee.responseStatus !== "declined")
    .map((attendee) => attendee.email!.toLowerCase());
}

export async function syncGoogleCalendar(
  prisma: PrismaClient,
  userId: string,
  options: { pageToken?: string | null; maxResults?: number } = {},
) {
  const integration = await getConnectedIntegration(prisma, userId, IntegrationService.GOOGLE_CALENDAR);
  await prisma.integration.update({ where: { id: integration.id }, data: { syncStatus: "syncing", lastError: null } });

  try {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("orderBy", "startTime");
    url.searchParams.set("timeMin", new Date(Date.now() - 1000 * 60 * 60 * 24 * 90).toISOString());
    url.searchParams.set("timeMax", new Date(Date.now() + 1000 * 60 * 60 * 24 * 90).toISOString());
    url.searchParams.set("maxResults", String(options.maxResults ?? 100));
    if (options.pageToken) url.searchParams.set("pageToken", options.pageToken);
    const payload = await googleFetch<CalendarEventsResponse>(prisma, userId, IntegrationService.GOOGLE_CALENDAR, url.toString());

    let imported = 0;
    const touchedContactIds = new Set<string>();
    // Contacts that lost an event; their count and last interaction are rebuilt from what remains.
    const unlinkedContactIds = new Set<string>();
    for (const event of payload.items ?? []) {
      const startsAt = eventDate(event.start);
      const endsAt = eventDate(event.end);
      if (!startsAt || !endsAt) continue;
      const attendees = (event.attendees ?? []).map((attendee) => attendee.email).filter(Boolean) as string[];
      const contactEmails = meetingContactEmails(event.attendees);
      const matchingContact = contactEmails.length
        ? await prisma.contact.findFirst({ where: { userId, primaryEmail: { in: contactEmails } } })
        : null;
      const existingEvent = await prisma.calendarEvent.findUnique({
        where: { userId_calendarId_providerEventId: { userId, calendarId: "primary", providerEventId: event.id } },
        select: { id: true, contactId: true },
      });
      if (existingEvent?.contactId && existingEvent.contactId !== matchingContact?.id) {
        // The linked contact left the event, so their health must be recalculated too.
        touchedContactIds.add(existingEvent.contactId);
        unlinkedContactIds.add(existingEvent.contactId);
      }
      const newlyLinked = Boolean(matchingContact) && existingEvent?.contactId !== matchingContact?.id;

      await prisma.calendarEvent.upsert({
        where: { userId_calendarId_providerEventId: { userId, calendarId: "primary", providerEventId: event.id } },
        create: {
          userId,
          contactId: matchingContact?.id,
          providerEventId: event.id,
          title: event.summary ?? null,
          description: event.description ?? null,
          location: event.location ?? null,
          htmlLink: event.htmlLink ?? null,
          meetingUrl: event.hangoutLink ?? event.conferenceData?.entryPoints?.find((entry) => entry.uri)?.uri ?? null,
          attendees,
          startsAt,
          endsAt,
          status: event.status ?? null,
        },
        update: {
          // Null, not undefined, so a contact who left the event is unlinked.
          contactId: matchingContact?.id ?? null,
          title: event.summary ?? null,
          description: event.description ?? null,
          location: event.location ?? null,
          htmlLink: event.htmlLink ?? null,
          meetingUrl: event.hangoutLink ?? event.conferenceData?.entryPoints?.find((entry) => entry.uri)?.uri ?? null,
          attendees,
          startsAt,
          endsAt,
          status: event.status ?? null,
        },
      });
      if (matchingContact) {
        await prisma.contact.update({
          where: { id: matchingContact.id },
          data: {
            interactionCount: newlyLinked ? { increment: 1 } : undefined,
          },
        });
        touchedContactIds.add(matchingContact.id);
        await advanceLastInteraction(prisma, userId, matchingContact.id, startsAt);
        await prisma.contactInteraction.upsert({
          where: {
            userId_type_providerId: {
              userId,
              type: ContactInteractionType.CALENDAR_MEETING,
              providerId: event.id,
            },
          },
          create: {
            userId,
            contactId: matchingContact.id,
            type: ContactInteractionType.CALENDAR_MEETING,
            providerId: event.id,
            occurredAt: startsAt,
            metadata: {
              title: event.summary ?? null,
              attendeeEmails: attendees,
              htmlLink: event.htmlLink ?? null,
            } as Prisma.InputJsonObject,
          },
          update: {
            contactId: matchingContact.id,
            occurredAt: startsAt,
          },
        });
        await prisma.relationshipEdge.upsert({
          where: {
            userId_fromNodeId_toNodeId_relationship_source: {
              userId,
              fromNodeId: userId,
              toNodeId: matchingContact.id,
              relationship: "Calendar meeting",
              source: "Google Calendar",
            },
          },
          create: {
            userId,
            fromNodeId: userId,
            fromNodeLabel: integration.accountEmail,
            fromNodeType: "user",
            toNodeId: matchingContact.id,
            toNodeLabel: matchingContact.fullName ?? matchingContact.primaryEmail,
            toNodeType: "contact",
            relationship: "Calendar meeting",
            strength: 7,
            evidence: "A Google Calendar event includes this contact as an attendee.",
            source: "Google Calendar",
            sourceRecordId: event.id,
          },
          update: {
            toNodeLabel: matchingContact.fullName ?? matchingContact.primaryEmail,
            evidence: "A Google Calendar event includes this contact as an attendee.",
            sourceRecordId: event.id,
          },
        });
        await recalculateRelationshipStrength(prisma, userId, matchingContact.id);
      } else if (existingEvent) {
        await prisma.contactInteraction.deleteMany({
          where: { userId, type: ContactInteractionType.CALENDAR_MEETING, providerId: event.id },
        });
      }
      imported += 1;
    }

    const unlinked = Array.from(unlinkedContactIds);
    await rebuildContactInteractionSummary(prisma, userId, unlinked);
    for (const contactId of unlinked) {
      await recalculateRelationshipStrength(prisma, userId, contactId);
    }
    await refreshRelationshipHealthAfterSync(prisma, userId, Array.from(touchedContactIds), "Google Calendar");

    await prisma.integration.update({
      where: { id: integration.id },
      data: {
        syncStatus: payload.nextPageToken ? "queued" : "idle",
        syncCursor: payload.nextPageToken ? ({ pageToken: payload.nextPageToken } as Prisma.InputJsonObject) : Prisma.JsonNull,
        recordsProcessed: { increment: imported },
        lastSyncedAt: payload.nextPageToken ? integration.lastSyncedAt : new Date(),
        lastError: null,
      },
    });
    await audit(prisma, {
      userId,
      actor: "Google Calendar sync",
      action: "Calendar events imported",
      outcome: "completed",
      dataSource: "Google Calendar",
      details: `${imported} events processed from the primary calendar.${payload.nextPageToken ? " More pages remain." : ""}`,
    });
    return { imported, nextPageToken: payload.nextPageToken ?? null, done: !payload.nextPageToken };
  } catch (error) {
    await prisma.integration.update({
      where: { id: integration.id },
      data: { syncStatus: "error", lastError: error instanceof Error ? error.message : "Unknown Calendar sync error" },
    });
    throw error;
  }
}

export async function getGoogleAvailability(
  prisma: PrismaClient,
  userId: string,
  input: { timeMin: string; timeMax: string; timezone?: string },
) {
  return googleFetch<FreeBusyResponse>(
    prisma,
    userId,
    IntegrationService.GOOGLE_CALENDAR,
    "https://www.googleapis.com/calendar/v3/freeBusy",
    {
      method: "POST",
      body: JSON.stringify({
        timeMin: input.timeMin,
        timeMax: input.timeMax,
        timeZone: input.timezone ?? "America/Los_Angeles",
        items: [{ id: "primary" }],
      }),
    },
  );
}

export async function createGoogleCalendarEvent(
  prisma: PrismaClient,
  userId: string,
  input: {
    summary: string;
    description?: string;
    attendees: string[];
    startsAt: string;
    endsAt: string;
    createMeetLink?: boolean;
  },
) {
  return googleFetch<CalendarInsertResponse>(
    prisma,
    userId,
    IntegrationService.GOOGLE_CALENDAR,
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1",
    {
      method: "POST",
      body: JSON.stringify({
        summary: input.summary,
        description: input.description,
        attendees: input.attendees.map((email) => ({ email })),
        start: { dateTime: input.startsAt },
        end: { dateTime: input.endsAt },
        conferenceData: input.createMeetLink
          ? {
              createRequest: {
                requestId: `largevcmodel-${Date.now()}`,
                conferenceSolutionKey: { type: "hangoutsMeet" },
              },
            }
          : undefined,
      }),
    },
  );
}
