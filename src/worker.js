import { WorkflowEntrypoint } from "cloudflare:workers";
import { instantViewReader } from "./instant-view.js";
import { serveInstantViewSetup } from "./setup/index.js";
import { readSource, summarize } from "./summary.js";
import { sendReply } from "./telegram.js";
import { handleWebhook } from "./webhook.js";

export default {
  fetch(request, env) {
    const setup = serveInstantViewSetup(request, env);
    return setup ?? handleWebhook(request, env);
  },
};

export class SummaryWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const job = event.payload;
    let reply = job.reply;
    const noRetry = { retries: { limit: 0, delay: "1 second" } };
    if (!reply) {
      const content = await step.do("read Telegram source", {
        ...noRetry,
        timeout: "2 minutes",
      }, () => readSource(this.env, job.source, instantViewReader(this.env.TG_INSTANT_VIEW, job.privateUserId)));
      reply = await step.do("summarize content", {
        ...noRetry,
        timeout: "2 minutes",
      }, () => summarize(this.env, job.source.type, content.text, content.notes));
    }
    const retryAfter = await step.do("send Telegram reply", noRetry, async () => {
      try {
        await sendReply(this.env.TG_BOT_TOKEN, job, reply);
        return 0;
      } catch (error) {
        if (error.code !== 429) throw error;
        return Math.max(1, Number(error.retryAfter) || 5);
      }
    });
    if (retryAfter) {
      await step.sleep("wait for Telegram rate limit", `${retryAfter} seconds`);
      await step.do("send after rate limit", noRetry, async () => {
        await sendReply(this.env.TG_BOT_TOKEN, job, reply);
      });
    }
  }
}
