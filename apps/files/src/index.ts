import { handleRequest } from "./handler";

interface Env {
  DOCUMENTS: R2Bucket;
}

export default {
  fetch(request, env) {
    return handleRequest(request, { bucket: env.DOCUMENTS });
  },
} satisfies ExportedHandler<Env>;
