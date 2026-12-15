import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractModerne, parseModerneDay, parseModerneScheduleDays } from "../src/extractors/moderne.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("Cinéma Moderne", () => {
  it("reads the days the schedule strip offers, leaving out the empty ones", () => {
    expect(parseModerneScheduleDays(fixture("moderne-schedule.html"))).toEqual(["2026-12-15", "2026-12-17", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"]);
  });

  it("reads each screening of a day with its Montreal time, version, year and ticket link", () => {
    const { showtimes, warnings } = parseModerneDay(fixture("moderne-day.html"), "2026-12-20");
    expect(warnings).toEqual([]);
    expect(showtimes.map((showtime) => showtime.startsAt)).toEqual([
      "2026-12-20T10:00:00-05:00", "2026-12-20T12:15:00-05:00", "2026-12-20T14:15:00-05:00",
      "2026-12-20T17:00:00-05:00", "2026-12-20T19:30:00-05:00", "2026-12-20T21:30:00-05:00",
    ]);
    expect(showtimes[0]).toMatchObject({
      venueSlug: "cinema-moderne",
      sourceUid: "the-history-of-concrete:2026-12-20T10:00",
      rawTitle: "The History of Concrete",
      detailUrl: "https://cinemamoderne.com/films/the-history-of-concrete/",
      ticketUrl: "https://cinemamoderne.ticketacces.net/fr/organisation/achat/index.cfm?RepresentationID=46306",
      releaseYear: 2026,
      tags: ["VOA"],
      sourcePayload: expect.objectContaining({ representationId: "46306", director: "John Wilson" }),
    });
    expect(showtimes.find((showtime) => showtime.rawTitle === "C.R.A.Z.Y.")).toMatchObject({ tags: ["VOSTA", "Ciné-tricot"], releaseYear: 2005 });
    expect(showtimes.at(-1)).toMatchObject({ rawTitle: "Ken Russell’s The Devils", releaseYear: 1971 });
  });

  it("reads a morning hour, an hour without minutes, and a day with nothing on", () => {
    const day = (time: string) => `<div class="schedule__result"><div class="schedule__result-rep"><span class="schedule__result-time">${time}</span><span class="schedule__result-format">(VOF + Q&amp;A)</span></div><a href="https://cinemamoderne.com/films/le-petit-prince/" class="schedule__result-title">Le petit prince</a></div>`;
    expect(parseModerneDay(day("Samedi 19 décembre, 9h30"), "2026-12-19").showtimes[0]).toMatchObject({ startsAt: "2026-12-19T09:30:00-05:00", tags: ["VOF", "Q&A"] });
    expect(parseModerneDay(day("Samedi 19 décembre, 9h30"), "2026-12-19").showtimes[0]?.ticketUrl).toBeUndefined();
    expect(parseModerneDay(day("Samedi 19 décembre, 20h"), "2026-12-19").showtimes[0]?.startsAt).toBe("2026-12-19T20:00:00-05:00");
    expect(parseModerneDay(day("Samedi 19 décembre"), "2026-12-19").warnings).toEqual([expect.stringMatching(/unreadable time/)]);
    expect(parseModerneDay('<p class="no-results">Aucune représentation.</p>', "2026-12-16")).toEqual({ showtimes: [], warnings: [] });
  });

  describe("extractModerne", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("reads the strip of days, then asks for each day inside the range, and warns about a day it cannot read", async () => {
      const posted: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://cinemamoderne.com/horaire/") return new Response(fixture("moderne-schedule.html"));
        expect(url).toBe("https://cinemamoderne.com/wp-admin/admin-ajax.php");
        expect(init?.method).toBe("POST");
        const form = new URLSearchParams(String(init?.body));
        expect(form.get("action")).toBe("filter_schedule");
        const day = form.get("day")!;
        posted.push(day);
        if (day === "2026-12-21") return new Response("gone", { status: 404 });
        return new Response(day === "2026-12-20" ? fixture("moderne-day.html") : '<p class="no-results">Aucune représentation.</p>');
      }));
      const filmPages: string[] = [];
      // 2026-12-17 to 2026-12-21 in Montreal.
      const batch = await extractModerne({ start: new Date("2026-12-17T15:00:00Z"), end: new Date("2026-12-21T15:00:00Z") }, {
        fetchPage: async (url) => {
          filmPages.push(url.toString());
          return `<html><head><meta property="og:image" content="/img/${url.pathname.split("/").filter(Boolean).at(-1)}.jpg"><meta property="og:description" content="The film's own page describes it in a sentence long enough to keep."></head><body></body></html>`;
        },
      });
      expect(posted).toEqual(["2026-12-17", "2026-12-19", "2026-12-20", "2026-12-21"]);
      expect(batch.showtimes).toHaveLength(6);
      expect(batch.warnings).toEqual([expect.stringMatching(/^2026-12-21: POST .* failed with 404/)]);
      // Each film's page is read once, for its still and blurb; the schedule already had the year.
      expect(filmPages.length).toBe(new Set(batch.showtimes.map((showtime) => showtime.detailUrl)).size);
      expect(batch.showtimes.every((showtime) => showtime.imageUrl?.startsWith("https://cinemamoderne.com/img/") && showtime.synopsis?.startsWith("The film's own page"))).toBe(true);
    });

    it("fails when the strip of days cannot be read", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
      await expect(extractModerne({ start: new Date("2026-12-17T15:00:00Z"), end: new Date("2026-12-21T15:00:00Z") })).rejects.toThrow(/GET https:\/\/cinemamoderne.com\/horaire\/ failed with 404/);
    });
  });
});
