// The measurement vendors behind the tracking endpoint. An impression asks for
// many of them (5 to 15 is usual): the record carries one URL per event, and
// this is where it becomes the vendors' own. The hosts do not exist and the
// requests are held, not sent: a demo that loops would report the same ads for
// ever.

/** Each ad's vendors. All of them want the impression, the first three want
 *  the rest too. */
const VENDORS = { ad1: 5, ad2: 8, ad3: 12 };
const EVERY_EVENT = 3;

const template = (n) =>
  `https://vendor${n}.example/t?e=EVENT&ad=[UNIVERSALADID]&pos=[PODSEQUENCE]&t=[TIMESTAMP]&cb=[CACHEBUSTING]&ua=[DEVICEUA]`;

/** The macros of VAST 4.2 (section 6) that this endpoint can fill in. It does
 *  so per request, so no viewer's value is ever in a record. */
function macros({ name, index, at, userAgent }) {
  return {
    TIMESTAMP: new Date(at).toISOString(),
    CACHEBUSTING: String(Math.floor(Math.random() * 1e8)).padStart(8, '0'),
    UNIVERSALADID: `urn:com:example:ads:id ${name}`,
    PODSEQUENCE: String(index + 1),
    DEVICEUA: userAgent ?? '',
  };
}

/** @p text with its macros replaced, as URL parts; -1 is VAST's "not known". */
export function fillMacros(text, values) {
  return text.replace(/\[([A-Z]+)\]/g, (_, name) => encodeURIComponent(values[name] || '-1'));
}

/** The vendor requests that one event of one viewer stands for. */
export function vendorUrls(event, beacon) {
  const count = Object.hasOwn(VENDORS, beacon.name) ? VENDORS[beacon.name] : 0;
  const values = macros(beacon);
  return Array.from({ length: event === 'impression' ? count : Math.min(count, EVERY_EVENT) },
    (_, i) => fillMacros(template(i + 1).replace('EVENT', event), values));
}
