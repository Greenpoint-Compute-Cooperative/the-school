import type { Ctx } from './ctx.ts';
import { DATA_NOTE_TEXT, SUPPORTED_VERSIONS } from './mcp.ts';
import { listPrograms, listRooms } from './services/catalog.ts';

/** GET /llms.txt */
export async function llmsTxt(ctx: Ctx): Promise<string> {
  const [rooms, programs] = await Promise.all([listRooms(ctx), listPrograms(ctx)]);
  const floors = new Map<string, string[]>();
  for (const r of rooms) {
    if (!r.bookable) continue;
    floors.set(r.floor_label, [...(floors.get(r.floor_label) ?? []), `${r.name} — "${r.floor_name}" (id ${r.id}${r.sqft ? `, ${r.sqft} sq ft` : ''}${r.capacity ? `, seats ${r.capacity}` : ''})`]);
  }
  const o = ctx.origin;
  return `# The School — classes

> Classes at The School, a community building in a former convent at 29 Nassau Ave, Brooklyn, NY 11222 (https://theschool.nyc). Approved instructors list one-time classes, fixed series and weekly classes and set their own prices; the public browses, books and pays. Every instructor and every class is approved by a person before it is listed.

All times are New York time (America/New_York). The API returns UTC ISO times plus a local label.

${DATA_NOTE_TEXT}

## For agents

- MCP endpoint: ${o}/mcp (Streamable HTTP, stateless JSON; protocol versions ${SUPPORTED_VERSIONS.join(', ')}). Tools: list_programs, list_rooms, room_availability, search_classes, get_class, list_instructors, get_instructor, list_class_requests, request_class, vote_for_request, apply_to_teach, book_class.
- book_class creates a booking that holds seats for 30 minutes and returns a checkout link. An agent never pays: give the link to the person. Free classes are confirmed at once. Use a person's name and email only with their permission.
- JSON API: ${o}/api/classes, ${o}/api/classes/{slug}, ${o}/api/sessions, ${o}/api/calendar.ics, ${o}/api/instructors, ${o}/api/programs, ${o}/api/rooms, ${o}/api/requests.

## Programs

${programs.map((p) => `- ${p.name} (${p.slug}): ${p.blurb || 'no description yet'} — ${p.class_count} upcoming classes`).join('\n')}

## Rooms by floor

${[...floors.entries()].map(([floor, list]) => `### ${floor}\n${list.map((x) => `- ${x}`).join('\n')}`).join('\n\n')}

## Pages

- [Classes](${o}/classes/)
- [Calendar feed (iCal)](${o}/api/calendar.ics)
- [Teach at The School](${o}/teach/)
`;
}
