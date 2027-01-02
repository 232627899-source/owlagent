export default {
  home: {
    greet: {
      morning: "早安，想做點什麼？",
      noon: "午安，想做點什麼？",
      afternoon: "下午好，想做點什麼？",
      evening: "晚上好，想做點什麼？",
      night: "夜深了，想做點什麼？",
    },
    commands: "設定",
    steerPlaceholder: '補充說明，不會中斷目前的工作…',
    queuePlaceholder: '任務執行中，傳送後會排入佇列，等目前的任務完成再開始…',

    placeholder: "說說你的想法，或加入檔案…",
    send: '傳送',
    actions: {
      organize: "整理會議紀錄",
      present: "製作簡報",
      analyze: "分析表格資料",
      review: "審查程式碼",
    },
    hints: {
      organize: "列出結論、負責人與完成時間",
      present: "安排每頁內容，突顯重點",
      analyze: "找出趨勢，解釋異常",
      review: "檢查邏輯與遺漏的測試",
    },
    examples: {
      organize: "請根據會議資料整理議題、結論與待辦。列出負責人與截止日期，缺漏處標為待確認。",
      present: "請根據資料製作一份簡報。先確認受眾與目標，再以每頁一個重點安排內容，註明資料來源。",
      analyze: "請分析這份表格。先檢查缺漏、重複與統計方式，再用圖表說明主要趨勢與異常，區分事實與推測。",
      review: "請審查這次程式碼變更，依影響程度列出問題、檔案位置、重現條件與建議的回歸測試。先不要修改程式碼。",
    },
  },
  command: { placeholder: '搜尋功能或命令…' },
};
