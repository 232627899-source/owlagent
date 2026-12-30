export default {
  home: {
    greet: {
      morning: "早上好，想做点什么？",
      noon: "中午好，想做点什么？",
      afternoon: "下午好，想做点什么？",
      evening: "晚上好，想做点什么？",
      night: "夜深了，想做点什么？",
    },
    commands: "设置",
    steerPlaceholder: '补充给正在干活的 AI…（发出不打断）',
    queuePlaceholder: '任务运行中，发出将排队·前一个完成后自动开始…',
    placeholder: "说说你的想法，或添加文件…",
    send: '发送',
    actions: {
      organize: "整理会议纪要",
      present: "制作演示文稿",
      analyze: "分析表格数据",
      review: "审查代码",
    },
    hints: {
      organize: "列出结论、负责人和完成时间",
      present: "安排每页内容，突出重点",
      analyze: "找出趋势，解释异常",
      review: "找出逻辑错误和漏测场景",
    },
    examples: {
      organize: "请根据会议材料整理议题、结论和待办。每项待办列出负责人和截止日期，未明确的信息标为待确认。",
      present: "请根据材料制作一份演示文稿。先确认受众和目标，再按每页一个重点安排内容，为关键数据注明来源。",
      analyze: "请分析这份表格。先检查缺失、重复和统计口径，再用图表说明主要趋势和异常，区分事实和推测。",
      review: "请审查这次代码改动，按影响程度列出问题、文件位置、复现条件和建议的回归测试。先不要修改代码。",
    },
  },
  command: { placeholder: '搜索功能或命令…' },
};
