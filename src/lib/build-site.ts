/**
 * Build the static GitHub Pages site (site-dist/index.html) from the cached provider data.
 * The page is site/template.html with the provider data, service-area boundaries and map styles inlined.
 * The map library and fonts are served from the site itself (site-dist/assets, content-hashed names) so
 * visitors don't wait on connections to font or CDN servers.
 * Run with: bun run build:site
 */

import { execSync } from "child_process";
import { createHash } from "crypto";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { getLocationIndex } from "./api";

import type { ProviderDetail } from "@/types/providers";

const root = process.cwd();
const round = (n: number) => Math.round(n * 1e5) / 1e5;

// Compact records: a = address, r = region, c = [lat, lng], p = providers (n name, s source, t services,
// d detail, o office, w website). Phone numbers are left off the public site.
const compact = (p: ProviderDetail) => ({
  n: p.name,
  s: p.source,
  t: p.type,
  ...(p.detail ? { d: p.detail } : {}),
  ...(p.office ? { o: 1 } : {}),
  ...(p.unconfirmed ? { u: 1 } : {}),
  ...(p.serves ? { sv: p.serves } : {}),
  ...(p.website ? { w: p.website } : {}),
});

const locations = [...getLocationIndex().values()].map((entry) => ({
  a: entry.address,
  r: entry.region,
  ...(entry.county ? { co: entry.county } : {}),
  c: [round(entry.lat), round(entry.lng)],
  p: entry.providers.map(compact),
}));

// Outlines of the five OPWDD regions (made by src/lib/build-boundaries.ts)
const basemap = readFileSync(join(root, "src/data/boundaries/opwdd-regions.json"), "utf-8");

// When the data was last checked against the sources: the weekly refresh writes src/data/last-checked.json every
// week, even when nothing changed. Before that file exists, use the last commit that touched the data, then today.
let dataDate = new Date();
try {
  const lastChecked = JSON.parse(readFileSync(join(root, "src/data/last-checked.json"), "utf-8")).checked as string;
  dataDate = new Date(`${lastChecked}T12:00:00Z`);
} catch {
  try {
    const iso = execSync("git log -1 --format=%cI -- src/data", { encoding: "utf-8" }).trim();
    if (iso) dataDate = new Date(iso);
  } catch {
    // not a git checkout; keep today
  }
}
const dataDateLabel = dataDate.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });

interface About {
  show?: boolean;
  heading?: string;
  intro?: string;
  people?: { name?: string; role?: string }[];
  story?: string[];
  signoff?: string;
}

/**
 * The "About us" section, from site/about.json. Returns null (the page then hides the About button) until it is
 * switched on and every listed person has a name, so placeholder text never reaches the public site.
 */
function aboutSection(): Omit<About, "show"> | null {
  const about: About = JSON.parse(readFileSync(join(root, "site/about.json"), "utf-8"));
  const people = (about.people ?? []).map((p) => ({ name: p.name?.trim() ?? "", role: p.role?.trim() ?? "" }));
  const story = (about.story ?? []).map((s) => s.trim()).filter(Boolean);
  if (!about.show) return null;
  if (people.length === 0 || people.some((p) => !p.name)) {
    console.warn("site/about.json: \"show\" is true but a name is missing, so the About section stays hidden");
    return null;
  }
  return { heading: about.heading?.trim() || "About us", intro: about.intro?.trim() ?? "", people, story, signoff: about.signoff?.trim() ?? "" };
}

interface BenefitsOrg { kind?: string; name?: string; website?: string; services?: string[]; serves?: string; about?: string; connected?: string; listed?: string }

/**
 * "Benefits & support" (site/benefits-help.json): statewide organizations that help with SSI, SSDI and Medicaid
 * applications, or fund care and daily-life needs, listed by hand at their request. An entry needs a name and an https website; anything else is left out with a
 * warning, so a half-filled entry never reaches the public site.
 */
function benefitsHelp() {
  const file: { organizations?: BenefitsOrg[] } = JSON.parse(readFileSync(join(root, "site/benefits-help.json"), "utf-8"));
  return (file.organizations ?? []).flatMap((o) => {
    const name = o.name?.trim() ?? "", website = o.website?.trim() ?? "";
    if (!name || !/^https:\/\//.test(website)) {
      console.warn(`site/benefits-help.json: skipped an entry without a name or an https website (${name || "no name"})`);
      return [];
    }
    const kind = o.kind === "funding" ? "funding" : "benefits";
    return [{ kind, name, website, services: (o.services ?? []).map((x) => x.trim()).filter(Boolean), serves: o.serves?.trim() ?? "", about: o.about?.trim() ?? "", connected: o.connected?.trim() ?? "" }];
  });
}

/** The "Get your organization listed" form link (site/listing-form.json); empty hides the box on the site. */
function listingForm(): string {
  const url = (JSON.parse(readFileSync(join(root, "site/listing-form.json"), "utf-8")).url ?? "").trim();
  if (!url) return "";
  if (!/^https:\/\/(docs\.google\.com\/forms\/|forms\.gle\/|tally\.so\/)/.test(url)) {
    console.warn(`site/listing-form.json: ignored "${url}" (expected a Google Forms or Tally link)`);
    return "";
  }
  return url;
}

// JSON is safe inside <script type="application/json"> once "<" is escaped
const inline = (json: string) => json.replace(/</g, "\\u003c");

const outDir = join(root, "site-dist");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "assets"), { recursive: true });

/** Copy a file into site-dist/assets with a content hash in its name; returns the URL to use in the page. */
function asset(source: string, name: string): string {
  const body = readFileSync(join(root, source));
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 10);
  const [base, ext] = [name.slice(0, name.lastIndexOf(".")), name.slice(name.lastIndexOf("."))];
  const file = `${base}.${hash}${ext}`;
  copyFileSync(join(root, source), join(outDir, "assets", file));
  return `assets/${file}`;
}

// Map styles are small, so they go inline (no extra request before the page can draw). Rules that point
// at Leaflet's bundled images are dropped: the page uses its own markers and controls.
const vendorCss = [
  "node_modules/leaflet/dist/leaflet.css",
  "node_modules/leaflet.markercluster/dist/MarkerCluster.css",
].map((f) => readFileSync(join(root, f), "utf-8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/[^{}]*\{[^{}]*url\([^)]*\)[^{}]*\}/g, "")
  .replace(/\s*\n\s*/g, "\n");

const html = readFileSync(join(root, "site/template.html"), "utf-8")
  .replace("/*__VENDOR_CSS__*/", vendorCss)
  .replaceAll("__LEAFLET_JS__", asset("node_modules/leaflet/dist/leaflet.js", "leaflet.js"))
  .replaceAll("__MARKERCLUSTER_JS__", asset("node_modules/leaflet.markercluster/dist/leaflet.markercluster.js", "markercluster.js"))
  .replaceAll("__FONT_NUNITO__", asset("node_modules/@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2", "nunito.woff2"))
  .replaceAll("__FONT_FREDOKA__", asset("node_modules/@fontsource/fredoka/files/fredoka-latin-600-normal.woff2", "fredoka-600.woff2"))
  .replace("__LOCATIONS_JSON__", () => inline(JSON.stringify(locations)))
  .replace("__BASEMAP_JSON__", () => inline(basemap))
  .replace('/*__DATA_DATE__*/""', JSON.stringify(dataDateLabel))
  .replace("/*__ABOUT__*/null", () => inline(JSON.stringify(aboutSection())))
  .replace("/*__BENEFITS__*/[]", () => inline(JSON.stringify(benefitsHelp())))
  .replace('/*__LISTING_FORM__*/""', () => inline(JSON.stringify(listingForm())));

const leftover = html.match(/__[A-Z_]+__/);
if (leftover) throw new Error(`Unfilled placeholder in site/template.html: ${leftover[0]}`);

writeFileSync(join(outDir, "index.html"), html);
writeFileSync(join(outDir, ".nojekyll"), "");

// Feelings Garden moved to its own repository (blizelletormis97/feelings-garden); /feelings-garden/ keeps a page that
// forwards old links and a service worker that retires the old offline copy
cpSync(join(root, "site/feelings-garden"), join(outDir, "feelings-garden"), { recursive: true });

// Blizelle Tormis's portfolio page (the projects behind this site), at /blizelle-tormis/
cpSync(join(root, "site/blizelle-tormis"), join(outDir, "blizelle-tormis"), { recursive: true });

// Help search engines find the pages: a sitemap, and robots.txt pointing to it
const SITE = "https://iddproviderfinderny.org";
const today = new Date().toISOString().slice(0, 10);
writeFileSync(join(outDir, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE}/</loc><lastmod>${today}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>
  <url><loc>${SITE}/blizelle-tormis/</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>
</urlset>
`);
writeFileSync(join(outDir, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);

const providers = locations.reduce((n, l) => n + l.p.length, 0);
console.log(`Built site-dist/index.html: ${locations.length} locations, ${providers} providers, data as of ${dataDateLabel} (${Math.round(html.length / 1024)} KB)`);
