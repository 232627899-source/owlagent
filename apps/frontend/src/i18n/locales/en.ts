export default {
  home: {
    greet: {
      morning: "Good morning. How can I help?",
      noon: "Good afternoon. How can I help?",
      afternoon: "Good afternoon. How can I help?",
      evening: "Good evening. How can I help?",
      night: "Working late? How can I help?",
    },
    commands: "Settings",
    steerPlaceholder: "Add more for the working AI… (won't interrupt)",
    queuePlaceholder: "Task running — your message will queue and start after the current one…",

    placeholder: "Ask a question or attach a file…",
    send: 'Send',
    actions: {
      organize: "Meeting notes",
      present: "Build slides",
      analyze: "Analyze data",
      review: "Review code",
    },
    hints: {
      organize: "Decisions, owners and deadlines",
      present: "Plan the key point of each slide",
      analyze: "Find trends and explain outliers",
      review: "Check logic and missing tests",
    },
    examples: {
      organize: "Summarize the meeting topics, decisions and actions. List owners and due dates. Flag anything missing for confirmation.",
      present: "Create a slide deck from the material. Confirm the audience and goal first. Give each slide one main point and cite key figures.",
      analyze: "Check this table for missing data, duplicates and inconsistent definitions. Chart trends and outliers, separating facts from hypotheses.",
      review: "Review these changes for bugs. Rank issues by impact and list file locations, reproduction steps and regression tests. Do not edit any files yet.",
    },
  },
  command: { placeholder: 'Search features or commands…' },
};
