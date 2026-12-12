import { DurableObject } from "cloudflare:workers";
import { handleRequest } from "./handler";
import { type ClientKind, createMeter, type DayUsage } from "./metering";
import { nextClose, UsageStore } from "./usage-store";

interface Env {
  DOCUMENTS: R2Bucket;
  USAGE: DurableObjectNamespace<UsageCounter>;
  METER_SECRET?: string;
  USAGE_TOKEN?: string;
}

export class UsageCounter extends DurableObject<Env> {
  private readonly store: UsageStore;
  private alarmChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new UsageStore(ctx.storage.sql);
  }

  async record(day: string, client: string, kind: ClientKind): Promise<number> {
    if (!this.alarmChecked) {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(nextClose(new Date()));
      }
      this.alarmChecked = true;
    }
    return this.store.record(day, client, kind);
  }

  usage(): DayUsage[] {
    return this.store.usage();
  }

  async alarm(): Promise<void> {
    try {
      this.store.close(new Date());
      await this.ctx.storage.setAlarm(nextClose(new Date()));
    } catch (error) {
      this.alarmChecked = false;
      throw error;
    }
  }
}

export default {
  fetch(request, env, ctx) {
    const meter = createMeter(env.METER_SECRET, (index) => {
      const stub = env.USAGE.get(env.USAGE.idFromName(`shard-${index}`));
      return {
        record: (day, client, kind) => stub.record(day, client, kind),
        usage: () => stub.usage(),
      };
    });
    return handleRequest(request, {
      bucket: env.DOCUMENTS,
      meter,
      usageToken: env.USAGE_TOKEN,
      now: () => new Date(),
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
} satisfies ExportedHandler<Env>;
