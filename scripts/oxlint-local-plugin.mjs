export default {
  meta: {
    name: "local",
  },
  rules: {
    "no-empty-catch": {
      meta: {
        type: "problem",
        docs: {
          description: "Forbid empty catch blocks, including those only containing comments",
        },
        schema: [],
        messages: {
          noEmptyCatch:
            "Empty catch block is not allowed. All catches must log or handle the error.",
        },
      },
      create(context) {
        return {
          CatchClause(node) {
            if (node.body.body.length === 0) {
              context.report({
                node,
                messageId: "noEmptyCatch",
              });
            }
          },
        };
      },
    },
  },
};
