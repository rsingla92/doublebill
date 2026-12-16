import { load, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import type { DateTime } from "luxon";
import { extractedShowtimeSchema, type ExtractionBatch, type ExtractedShowtime } from "../contracts.js";
import { fetchText } from "../http.js";
import { absoluteUrl, cleanText, iso, mapWithConcurrency, parseDateTime, printedYear, usableDescription, usableImage } from "./utils.js";

const BASE = "https://www.hollywoodtheatre.ca";

export interface HollywoodPageResult {
  showtimes: ExtractedShowtime[];
  /** Set when a film page could not be read, so the batch is not mistaken for complete. */
  warning?: string;
  /**
   * Set when the page prints a doors time but no show time, and links to an Opendate
   * ticket page: that page lists each performance with both, so the caller can look the
   * show time up there and parse the page again with it.
   */
  showTimeLookup?: { ticketUrl: string; doors: string };
}

export interface HollywoodParseOptions {
  /** A show time found elsewhere (the ticket page), used only when the page prints none. */
  showTime?: string;
}

export function parseHollywoodEventLinks(html: string): string[] {
  const $ = load(html);
  return [...new Set(
    $(".event_item-2 a[href^='/events/'],.event_item-2 a[href^='https://www.hollywoodtheatre.ca/events/']")
      .map((_, element) => absoluteUrl($(element).attr("href")!, BASE))
      .get(),
  )];
}

const MONTHS: Record<string, string> = {
  jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June", jul: "July",
  aug: "August", sep: "September", sept: "September", oct: "October", nov: "November", dec: "December",
};
const WRITTEN_DATE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i;
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/;
/** "SHOW: 7:00pm", "Showtime 7pm", "Film starts at 7:00 PM". */
const SHOW_TIME = /\b(?:show(?:time)?s?|screening|film|movie|feature|starts?)\s*(?:at|@|:|-|–)?\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))/gi;
/** "from 7:00–10:00 PM": a running time in prose, where only the end carries am/pm. */
const TIME_RANGE = /\b(\d{1,2}(?::\d{2})?)\s*(?:[-–—]|to)\s*\d{1,2}(?::\d{2})?\s*([ap])\.?m\.?\b/gi;
/** "Doors 7:30pm", "DOORS: 6:00pm": when the doors open, used only to find the performance on the ticket page. */
const DOORS_TIME = /\bdoors?(?:\s+open)?\s*(?:at|@|:|-|–)?\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))/i;
const ANY_TIME = /.{0,30}\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\b.{0,10}/gi;

interface EventDate {
  /** "2026-10-03", "October 3 2026" or "October 3". */
  text: string;
  format: string;
  /** 24-hour start time when the structured date carried one. */
  clock?: string;
}

/**
 * The site's templates move the date around: it has lived in the meta description
 * and can appear as structured data or plain prose. Structured dates win; prose is
 * searched from the most specific source to the whole page.
 */
function findEventDate($: CheerioAPI, description: string, bodyText: string): EventDate | null {
  const structured = [
    ...$("time[datetime]").map((_, element) => $(element).attr("datetime") ?? "").get(),
    ...$("script[type='application/ld+json']").map((_, element) => $(element).text()).get(),
  ];
  for (const text of structured) {
    const iso = text.match(ISO_DATE);
    if (iso) return { text: iso[1]!, format: "yyyy-MM-dd", ...(iso[2] ? { clock: iso[2] } : {}) };
  }
  for (const text of [description, $("meta[property='og:description']").attr("content") ?? "", bodyText]) {
    const match = text.match(WRITTEN_DATE);
    if (!match) continue;
    const month = MONTHS[match[1]!.toLowerCase().slice(0, 4).replace(/[^a-z]/g, "")] ?? MONTHS[match[1]!.toLowerCase().slice(0, 3)]!;
    return match[3] ? { text: `${month} ${match[2]} ${match[3]}`, format: "LLLL d yyyy" } : { text: `${month} ${match[2]}`, format: "LLLL d" };
  }
  return null;
}

/**
 * The page's text in document order, one space between text nodes so adjacent elements
 * never fuse into one word. A label in its own element ("<strong>Show:</strong> 4:00pm")
 * stays in front of its value. Scripts and styles are left out.
 */
function textInOrder(nodes: AnyNode[]): string {
  const parts: string[] = [];
  const walk = (node: AnyNode): void => {
    if (node.type === "text") parts.push(node.data);
    else if (node.type === "tag" && "children" in node) node.children.forEach(walk);
  };
  nodes.forEach(walk);
  return cleanText(parts.join(" "));
}

const normalizeClock = (time: string): string => time.replaceAll(".", "").replace(/\s*(am|pm)$/i, " $1").toLowerCase();

export function parseHollywoodEventPage(html: string, pageUrl: string, reference?: DateTime, options: HollywoodParseOptions = {}): HollywoodPageResult {
  const $ = load(html);
  const categories = $("a[href^='/categories/']")
    .map((_, element) => cleanText($(element).text()).toLowerCase())
    .get();
  if (!categories.includes("film")) return { showtimes: [] };

  const rawTitle = cleanText($("h1.heading-events").first().text() || $("title").text().split(" at Hollywood")[0]);
  const description = $("meta[name='description']").attr("content") ?? "";
  const imageUrl = usableImage($("meta[property='og:image']").attr("content"), pageUrl);
  const synopsis = usableDescription(description);
  const bodyText = textInOrder($("body").contents().get());
  if (!rawTitle) return { showtimes: [], warning: `${pageUrl}: film page has no title` };
  const date = findEventDate($, description, bodyText);
  if (!date) return { showtimes: [], warning: `${pageUrl}: film page has no recognisable date (description: "${description.slice(0, 120)}")` };

  const showTimes = [...bodyText.matchAll(SHOW_TIME)].map((match) => normalizeClock(match[1]!));
  // With no labelled show time, a structured start time is the next best evidence,
  // then the start of a running time written in prose ("from 7:00–10:00 PM"), then a
  // show time the caller found on the ticket page. A doors time alone is never a start.
  const rangeStarts = [...bodyText.matchAll(TIME_RANGE)].map((match) => `${match[1]} ${match[2]!.toLowerCase()}m`);
  const timeSource = showTimes.length > 0 ? "page" : date.clock ? "structured" : rangeStarts.length > 0 ? "range" : options.showTime ? "ticket page" : null;
  const uniqueTimes = timeSource === "page" ? [...new Set(showTimes)]
    : timeSource === "structured" ? [date.clock!]
    : timeSource === "range" ? [rangeStarts[0]!]
    : timeSource === "ticket page" ? [normalizeClock(options.showTime!)]
    : [];
  // The event's own button sits after its times; "You might like" cards for other events
  // carry Get Tickets buttons too, sometimes earlier in the page.
  const isTicketLink = (_: number, element: AnyNode) => /(?:get|buy)\s*tickets/i.test(cleanText($(element).text()));
  const headerTicket = $(".event_times-wrapper").first().parent().nextAll().find("a[href]").filter(isTicketLink).first();
  const ticketAnchor = headerTicket.length > 0 ? headerTicket : $("a[href]").filter(isTicketLink).first();
  const ticketHref = ticketAnchor.attr("href");
  if (uniqueTimes.length === 0) {
    const seen = [...bodyText.matchAll(ANY_TIME)].map((match) => `"${match[0].trim()}"`).slice(0, 4);
    const doors = bodyText.match(DOORS_TIME)?.[1];
    const ticketUrl = ticketHref ? absoluteUrl(ticketHref, pageUrl) : undefined;
    return {
      showtimes: [],
      warning: `${pageUrl}: film page has no show time (times on page: ${seen.join(", ") || "none"})`,
      ...(doors && ticketUrl && new URL(ticketUrl).hostname === OPENDATE_HOST ? { showTimeLookup: { ticketUrl, doors: normalizeClock(doors) } } : {}),
    };
  }

  const slug = new URL(pageUrl).pathname.split("/").filter(Boolean).at(-1)!;
  const maxYear = (reference?.year ?? new Date().getFullYear()) + 1;
  const slugYear = Number(slug.match(/-((?:19|20)\d{2})$/)?.[1] ?? NaN);
  const releaseYear = slugYear >= 1888 && slugYear <= maxYear ? slugYear : printedYear(bodyText, maxYear);

  const showtimes = uniqueTimes.map((time, index) => {
    const formats = /[ap]m$/i.test(time) ? [`${date.format} h:mm a`, `${date.format} h a`] : [`${date.format} HH:mm`];
    const startsAt = parseDateTime(`${date.text} ${time}`, formats, reference ? { reference } : {});
    return extractedShowtimeSchema.parse({
      venueSlug: "hollywood-theatre",
      sourceUid: `${slug}:${index}:${startsAt.toISO()}`,
      rawTitle,
      startsAt: iso(startsAt),
      ...(releaseYear ? { releaseYear } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(synopsis ? { synopsis } : {}),
      detailUrl: pageUrl,
      ...(ticketHref ? { ticketUrl: absoluteUrl(ticketHref, pageUrl) } : {}),
      tags: categories.filter((category) => category !== "film"),
      sourcePayload: { description, categories, dateText: date.text, showTimeText: time, timeSource },
    });
  });
  return { showtimes };
}

const OPENDATE_HOST = "app.opendate.io";
const CLOCK = String.raw`\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?`;
/**
 * The two Opendate layouts, as [show, doors] pairs: a series page lists each performance
 * as "Dune Part Two 8:00 PM Doors at 7:30 PM"; an event page says "Doors: 5:00 PM - Show: 6:00 PM".
 */
const OPENDATE_SERIES_PERFORMANCE = new RegExp(String.raw`\b(${CLOCK})\s+Doors\s+at\s+(${CLOCK})`, "gi");
const OPENDATE_EVENT_TIMES = new RegExp(String.raw`\bDoors\s*:?\s*-?\s*(${CLOCK})\s*-?\s*Show\s*:?\s*-?\s*(${CLOCK})`, "gi");

/**
 * The show time of the performance on an Opendate ticket page whose doors open at
 * `doors`. A ticket page can list several performances (a double feature sells each
 * film separately); the doors time picks the one the film page describes.
 */
export function findOpendateShowTime(html: string, doors: string): string | undefined {
  const text = textInOrder(load(html)("body").contents().get());
  const clock = (time: string) => normalizeClock(time).replace(/^(\d{1,2}) /, "$1:00 ");
  const performances = [
    ...[...text.matchAll(OPENDATE_SERIES_PERFORMANCE)].map((match) => ({ show: match[1]!, doors: match[2]! })),
    ...[...text.matchAll(OPENDATE_EVENT_TIMES)].map((match) => ({ doors: match[1]!, show: match[2]! })),
  ];
  const match = performances.find((performance) => clock(performance.doors) === clock(doors));
  return match ? clock(match.show) : undefined;
}

export async function extractHollywood(maxPages = 20): Promise<ExtractionBatch> {
  const eventLinks = new Set<string>();
  const warnings: string[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const url = new URL("/events", BASE);
    if (page > 1) url.searchParams.set("8c848147_page", String(page));
    const html = await fetchText(url);
    const links = parseHollywoodEventLinks(html);
    links.forEach((link) => eventLinks.add(link));
    const hasNext = /aria-label=["']Next Page["']/.test(html) && links.length > 0;
    if (!hasNext) break;
    if (page === maxPages) warnings.push(`stopped at page cap (${maxPages}); listings may be incomplete`);
  }

  const pages = await mapWithConcurrency([...eventLinks], 4, async (url) => {
    try {
      const html = await fetchText(new URL(url));
      let result = parseHollywoodEventPage(html, url);
      if (result.showTimeLookup) {
        const showTime = findOpendateShowTime(await fetchText(new URL(result.showTimeLookup.ticketUrl)), result.showTimeLookup.doors);
        if (showTime) result = parseHollywoodEventPage(html, url, undefined, { showTime });
      }
      if (result.warning) warnings.push(result.warning);
      return result.showtimes;
    } catch (error) {
      warnings.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  });

  return {
    venueSlug: "hollywood-theatre",
    fetchedAt: new Date().toISOString(),
    showtimes: pages.flat(),
    warnings,
  };
}
