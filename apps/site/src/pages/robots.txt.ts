import type { APIRoute } from "astro";
import { ROBOTS_TXT } from "../lib/robots";

export const GET: APIRoute = async () =>
  new Response(ROBOTS_TXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
