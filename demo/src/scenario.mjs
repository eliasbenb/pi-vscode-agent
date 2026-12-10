// The story the demos tell. The scenes only click through it.

/** The folder VS Code opens. Its name shows up as "Pi [name]" in the agent picker. */
export const workspace = {
  name: "linux",
  branch: "master",
  files: {
    README: "Linux kernel\n============\n\nThere are several guides for kernel developers and users.\n",
    Makefile: "VERSION = 7\nPATCHLEVEL = 3\nSUBLEVEL = 0\nEXTRAVERSION =\nNAME = Baby Opossum Posse\n",
    "kernel/sched/core.c": [
      "// SPDX-License-Identifier: GPL-2.0-only",
      "/*",
      " *  kernel/sched/core.c",
      " *",
      " *  Core kernel CPU scheduler code",
      " */",
      "#include <linux/sched.h>",
      "",
      "/*",
      " * __schedule() is the main scheduler function.",
      " *",
      " * The main means of driving the scheduler and thus entering this function are:",
      " *   1. Explicit blocking: mutex, semaphore, waitqueue, etc.",
      " *   2. TIF_NEED_RESCHED flag is checked on interrupt and userspace return paths.",
      " *   3. Wakeups don't really cause entry into schedule().",
      " */",
      "static void __sched notrace __schedule(int sched_mode)",
      "{",
      "\tstruct task_struct *prev, *next;",
      "\tstruct rq *rq;",
      "\tint cpu;",
      "",
      "\tcpu = smp_processor_id();",
      "\trq = cpu_rq(cpu);",
      "\tprev = rq->curr;",
      "\tnext = pick_next_task(rq, prev, &rf);",
      "\tif (likely(prev != next))",
      "\t\trq = context_switch(rq, prev, next, &rf);",
      "}",
      "",
    ].join("\n"),
    "init/main.c":
      "// SPDX-License-Identifier: GPL-2.0-only\n/*\n *  linux/init/main.c\n */\nvoid start_kernel(void)\n{\n}\n",
  },
};

/**
 * Pi lists its whole catalog for these providers, but only these models answer, from the fake endpoint, so scenes
 * pick from them. Each provider shows as a tab in the model picker.
 */
export const providers = {
  anthropic: [
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      contextWindow: 1_000_000,
      thinkingLevelMap: { minimal: null, off: null, xhigh: "xhigh", max: "max" },
    },
  ],
  "openai-codex": [
    {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      contextWindow: 500_000,
      thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
    },
  ],
  google: [
    {
      id: "gemini-pro-latest",
      name: "Gemini Pro Latest",
      contextWindow: 1_048_576,
      thinkingLevelMap: { off: null, minimal: null },
    },
  ],
};

/** The provider and ID of the model the pickers call `name`. */
export function findModel(name) {
  for (const [provider, models] of Object.entries(providers)) {
    const model = models.find((entry) => entry.name === name);
    if (model) return { provider, id: model.id };
  }
  throw new Error(`${name} isn't one of the scenario's models`);
}

/** The model and Pi thinking level the old chats used. */
export const defaultModel = { model: "GPT-6.2 Sol", thinking: "medium" };

/** Old chats in Pi's history. `ago` is in minutes; `unread` shows the blue dot. */
export const history = [
  { prompt: "Fix RCE. Make no mistakes.", reply: "Fixed. I made no mistakes.", ago: 35, unread: true },
  { prompt: "Migrate to Rust. Use 0 tokens", reply: "Done.", ago: 2 * 60 },
  { prompt: "Which file is the Linux?", reply: "`init/main.c`, mostly.", ago: 26 * 60, unread: true },
  { prompt: "Can Linus see me typing?", reply: "Only if you push.", ago: 3 * 24 * 60 },
  { prompt: "Does my computer love me?", reply: "It tolerates you.", ago: 6 * 24 * 60 },
];

/** The name Pi's host gets in Agents: Add Remote Agent Host…; Agents lists the workspace as "linux [Pi]". */
export const agentsHost = "Pi";

/**
 * What each scene asks, with which model and Pi thinking level, and the model's scripted reply: its steps, each
 * with optional `thinking`, `tools` to run, and `text`.
 */
export const scenes = {
  chat: {
    model: "Claude Opus 5.5",
    thinking: "high",
    prompt: "Where does the scheduler pick the next task?",
    reply: [
      {
        thinking:
          "The user wants the spot where the next task gets chosen. That's in the core scheduler. Let me read kernel/sched/core.c and find __schedule().",
        tools: [{ name: "read", arguments: { path: "kernel/sched/core.c" } }],
      },
      {
        thinking: "Found it: __schedule() calls pick_next_task(), then context_switch() if it changed.",
        text: [
          "In `kernel/sched/core.c`, inside **`__schedule()`**:",
          "",
          "```c",
          "next = pick_next_task(rq, prev, &rf);",
          "```",
          "",
          "1. `pick_next_task()` asks each scheduling class, highest priority first, for a runnable task.",
          "2. If that's a different task, `context_switch()` swaps to it.",
          "",
          "You get here by blocking explicitly, or when `TIF_NEED_RESCHED` is set and the kernel checks it on an interrupt or syscall return.",
        ].join("\n"),
      },
    ],
  },
  agents: {
    model: "GPT-6.2 Sol",
    thinking: "xhigh",
    prompt: "Mirror, Mirror, on the wall, who's the fairest scheduler of them all?",
    reply: [
      {
        thinking:
          "A fairy-tale question about schedulers. The honest answer is EEVDF, which replaced CFS and is the fair class's current implementation.",
        text: [
          "The mirror says **EEVDF**. ✨",
          "",
          "It replaced CFS as the fair scheduling class in Linux 6.6. Each task gets a *virtual deadline*, and the scheduler runs the eligible task whose deadline is earliest, so latency-sensitive tasks stop waiting behind CPU hogs.",
          "",
          "CFS was fair too, just not *the fairest*.",
        ].join("\n"),
      },
    ],
  },
};
