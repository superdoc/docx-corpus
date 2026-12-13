import type { APIRoute } from "astro";
import { absoluteUrl, routes } from "../lib/routes";
import { getPublishedExampleSlices } from "../lib/data";

export const GET: APIRoute = async () => {
  const slices = await getPublishedExampleSlices();
  const today = new Date().toISOString().split("T")[0];
  const urls = [
    absoluteUrl(routes.examplesIndex()),
    ...slices.map((s) => absoluteUrl(routes.example(s.type.slug))),
  ];

  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map((loc) => `  <url><loc>${loc}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
    `\n</urlset>\n`;

  return new Response(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};
