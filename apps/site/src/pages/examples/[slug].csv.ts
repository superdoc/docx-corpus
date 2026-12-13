import type { APIRoute, GetStaticPaths } from "astro";
import { getPublishedExampleSlices } from "../../lib/data";
import { examplesCsv } from "../../lib/examples";

export const getStaticPaths = (async () => {
  const slices = await getPublishedExampleSlices();
  return slices.map((slice) => ({ params: { slug: slice.type.slug } }));
}) satisfies GetStaticPaths;

export const GET: APIRoute = async ({ params }) => {
  const slices = await getPublishedExampleSlices();
  const slice = slices.find((s) => s.type.slug === params.slug);
  if (!slice) return new Response("Not found", { status: 404 });
  return new Response(examplesCsv(slice.rows), {
    headers: { "Content-Type": "text/csv; charset=utf-8" },
  });
};
