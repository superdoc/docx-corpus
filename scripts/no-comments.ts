import { definePlugin, defineRule } from "vite-plus/lint/plugins";

const noComments = defineRule({
  meta: {
    type: "suggestion",
    messages: {
      comment:
        "Remove this comment. Make the code say it with a name, a type, a test or a lint rule.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Shebang")
            context.report({ messageId: "comment", loc: comment.loc });
        }
      },
    };
  },
});

export default definePlugin({ meta: { name: "comments" }, rules: { "no-comments": noComments } });
