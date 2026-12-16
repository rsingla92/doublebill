import { load } from "cheerio";
import { DateTime } from "luxon";
import { extractedShowtimeSchema, type DateRange, type ExtractionBatch, type ExtractedShowtime } from "../contracts.js";
import { fetchText, postFormText } from "../http.js";
import { addPageDetails, cleanText, iso, TORONTO_TZ } from "./utils.js";

const BASE = "https://cinemamoderne.com";
const SCHEDULE_URL = new URL("/horaire/", BASE);
const SCHEDULE_AJAX_URL = new URL("/wp-admin/admin-ajax.php", BASE);

/**
 * Cinéma Moderne's /horaire/ page is a strip of days (`.schedule__dateselector-day`
 * with `data-date`, marked `empty` when nothing plays). Choosing a day posts
 * `action=filter_schedule&day=YYYY-MM-DD` to admin-ajax.php, which answers with that
 * day's screenings: one `.schedule__result` per screening, carrying the time, the
 * version label, a TicketAcces link with the screening's RepresentationID, the
 * title, the director and the film's details (language, running time, year, country).
 */
export interface ParsedModerneDay {
  showtimes: ExtractedShowtime[];
  warnings: string[];
}

/** The days the schedule strip offers, as YYYY-MM-DD, leaving out the days marked empty. */
export function parseModerneScheduleDays(html: string): string[] {
  const $ = load(html);
  return [...new Set(
    $(".schedule__dateselector-day[data-date]")
      .filter((_, element) => !$(element).hasClass("empty"))
      .map((_, element) => $(element).attr("data-date") ?? "")
      .get()
      .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)),
  )];
}

/** "Dimanche 20 décembre, 14h15" or "9h30": the clock time, as H:mm. */
const CLOCK = /(\d{1,2})\s*h\s*(\d{2})?\s*$/i;

/** Parse one day's answer from the schedule endpoint. `day` is the YYYY-MM-DD it was asked for. */
export function parseModerneDay(html: string, day: string, pageUrl = SCHEDULE_URL.toString()): ParsedModerneDay {
  const $ = load(html);
  const showtimes: ExtractedShowtime[] = [];
  const warnings: string[] = [];

  $(".schedule__result").each((_, resultElement) => {
    const result = $(resultElement);
    const titleLink = result.find("a.schedule__result-title").first();
    const rawTitle = cleanText(titleLink.text());
    const filmHref = titleLink.attr("href");
    const ticketHref = result.find("a.schedule__result-ticket[href]").first().attr("href");
    const details = new Map(
      result.find(".schedule__result-meta").map((__, element) => [[
        cleanText($(element).find(".schedule__result-subtitle").text()).toLowerCase(),
        cleanText($(element).find(".schedule__result-metatext").text()),
      ]]).get() as Array<[string, string]>,
    );
    const year = details.get("année")?.match(/^((?:18|19|20)\d{2})$/)?.[1];
    const director = cleanText(result.find(".schedule__result-director").text());

    result.find(".schedule__result-rep").each((__, repElement) => {
      const rep = $(repElement);
      const timeText = cleanText(rep.find(".schedule__result-time").text());
      const version = cleanText(rep.find(".schedule__result-format").text()).replace(/^\((.*)\)$/, "$1");
      if (!rawTitle || !timeText || !filmHref) {
        warnings.push(`${day} ${timeText} "${rawTitle}": screening is missing its title, time or film link`);
        return;
      }
      const clock = timeText.match(CLOCK);
      const startsAt = clock
        ? DateTime.fromFormat(`${day} ${clock[1]}:${clock[2] ?? "00"}`, "yyyy-MM-dd H:mm", { zone: TORONTO_TZ })
        : DateTime.invalid("no clock time");
      if (!startsAt.isValid) {
        warnings.push(`${day} "${timeText}" "${rawTitle}": unreadable time`);
        return;
      }
      const detailUrl = new URL(filmHref, pageUrl).toString();
      const slug = new URL(detailUrl).pathname.split("/").filter(Boolean).at(-1) ?? detailUrl;
      const ticketUrl = ticketHref ? new URL(ticketHref, pageUrl).toString() : undefined;
      try {
        showtimes.push(extractedShowtimeSchema.parse({
          venueSlug: "cinema-moderne",
          // The film slug and start time, as before the site moved to a day-by-day schedule,
          // so screenings already merged keep their identity.
          sourceUid: `${slug}:${startsAt.toFormat("yyyy-MM-dd'T'HH:mm")}`,
          rawTitle,
          startsAt: iso(startsAt),
          detailUrl,
          ...(ticketUrl ? { ticketUrl } : {}),
          ...(year ? { releaseYear: Number(year) } : {}),
          // "(VOSTA · Ciné-tricot)", "(VOF + Q&A)": the version and any event label.
          tags: version.split(/\s*[·+]\s*/).map((label) => label.trim()).filter(Boolean),
          sourcePayload: {
            day,
            timeText,
            version,
            director,
            details: Object.fromEntries(details),
            representationId: ticketUrl ? new URL(ticketUrl).searchParams.get("RepresentationID") : null,
          },
        }));
      } catch (error) {
        warnings.push(`${day} ${timeText} "${rawTitle}": ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  });

  return { showtimes, warnings };
}

export interface ModerneOptions {
  /** Page fetcher for the film pages, replaceable in tests. */
  fetchPage?: (url: URL) => Promise<string>;
}

export async function extractModerne(range: DateRange, options: ModerneOptions = {}): Promise<ExtractionBatch> {
  const showtimes: ExtractedShowtime[] = [];
  const warnings: string[] = [];
  const firstDay = DateTime.fromJSDate(range.start).setZone(TORONTO_TZ).toISODate() ?? "";
  const lastDay = DateTime.fromJSDate(range.end).setZone(TORONTO_TZ).toISODate() ?? "";

  // Without the strip of days there is nothing to ask for; let the run fail (or count as blocked).
  const days = parseModerneScheduleDays(await fetchText(SCHEDULE_URL)).filter((day) => day >= firstDay && day <= lastDay);
  if (days.length === 0) warnings.push(`${SCHEDULE_URL}: the schedule lists no days with screenings`);

  for (const day of days) {
    try {
      const parsed = parseModerneDay(await postFormText(SCHEDULE_AJAX_URL, { action: "filter_schedule", day }), day);
      showtimes.push(...parsed.showtimes);
      warnings.push(...parsed.warnings);
    } catch (error) {
      warnings.push(`${day}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The schedule has the year; the film's page has its still and blurb.
  await addPageDetails(showtimes, options.fetchPage ?? fetchText);
  return { venueSlug: "cinema-moderne", fetchedAt: new Date().toISOString(), showtimes, warnings };
}
