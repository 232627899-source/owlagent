// 按卡片标题里的关键词自动配图标（Font Awesome）；找不到合适的就不配，用编号代替
const path = require("path");
const fs = require("fs");
// 英文关键词（英文课件用）
const RULES_EN = [
  [/^(never|do not|don't)\b|\b(forbidden|prohibited|banned)\b/i, "FaBan", "warn"], [/\b(warning|fake|fraud|scam|danger|caution)\b/i, "FaExclamationTriangle", "warn"],
  [/\b(keys?|keyless)\b/i, "FaKey"], [/\b(park\w*|space)\b/i, "FaParking"], [/\b(battery|charg\w*)\b/i, "FaBatteryFull"], [/\b(wi-?fi|network|signal)\b/i, "FaWifi"], [/\b(tyres?|tires?|underbody)\b/i, "FaShieldAlt"],
  [/\b(quote|quotation|price|pricing)\b/i, "FaFileInvoiceDollar"], [/\b(cost|budget|money|commission|saving|save)\b/i, "FaCoins"], [/\b(bank|payment|pay|account)\b/i, "FaUniversity"],
  [/\b(contract|agreement|sign)\b/i, "FaFileContract"], [/\b(safe|safety|protect|warranty|secure)\b/i, "FaShieldAlt"], [/\b(time|hour|fast|quick|lead time|deadline)\b/i, "FaClock"],
  [/\b(schedule|plan|date|calendar)\b/i, "FaCalendarCheck"], [/\b(customer|client|buyer|user)s?\b/i, "FaUserCheck"], [/\b(team|colleague|partner)s?\b/i, "FaUserFriends"],
  [/\b(contact|phone|call)\b/i, "FaPhoneAlt"], [/\b(email|message|whatsapp)\b/i, "FaEnvelope"], [/\b(talk|ask|question|negotiat\w*)\b/i, "FaComments"],
  [/\b(data|accuracy|precise|efficien\w*|growth)\b/i, "FaChartLine"], [/\b(goal|target|key)\b/i, "FaBullseye"], [/\b(train\w*|learn\w*|course|exam)\b/i, "FaGraduationCap"],
  [/\b(quality|check|inspect\w*|test\w*)\b/i, "FaClipboardCheck"], [/\b(factory|plant|production|manufactur\w*)\b/i, "FaIndustry"], [/\b(warehouse|storage|stock|rack)\b/i, "FaWarehouse"],
  [/\b(car|vehicle|suv|tyre|tire)s?\b/i, "FaCar"], [/\b(ship\w*|deliver\w*|transport\w*|logistics)\b/i, "FaTruck"], [/\b(site|floor|road|aisle)s?\b/i, "FaRoad"],
  [/\b(global|export|overseas|international)\b/i, "FaGlobeAsia"],
  [/\b(maintenance|repair|spare|tool)s?\b/i, "FaTools"], [/\b(robot|product|machine|model)s?\b/i, "FaRobot"], [/\b(process|step|route)s?\b/i, "FaRoute"], [/\b(load|weight|heavy)\b/i, "FaWeightHanging"],
];
const RULES = [
  [/红线|禁止|不许|不能|一律不|严禁|违规/, "FaBan", "warn"], [/警告|注意|假冒|假的|造假|虚假|假客户|骗|风险|危险|隐患/, "FaExclamationTriangle", "warn"],
  [/报价|价格|报价单/, "FaFileInvoiceDollar"], [/成本|费用|预算|钱|收入|提成|工资|奖金/, "FaCoins"], [/银行|收款|付款|账户|回款/, "FaUniversity"],
  [/合同|协议|条款|签/, "FaFileContract"], [/安全|防护|保护|保障|质保/, "FaShieldAlt"], [/时间|小时|交期|期限|多久|天|请假|事假|病假|休假|年假/, "FaCalendarCheck"], [/时间|小时|交期|期限|多久/, "FaClock"],
  [/日程|计划|日期|行程|安排/, "FaCalendarCheck"], [/客户|用户|买家/, "FaUserCheck"], [/团队|同事|师傅|伙伴/, "FaUserFriends"],
  [/电话|联系|找谁/, "FaPhoneAlt"], [/邮件|消息|微信/, "FaEnvelope"], [/沟通|谈判|聊|说话|讲|问/, "FaComments"],
  [/数据|统计|指标|增长|效率/, "FaChartLine"], [/目标|重点|关键/, "FaBullseye"], [/学习|培训|考试|课程|手册/, "FaGraduationCap"],
  [/质量|检查|验收|核对|测试/, "FaClipboardCheck"], [/工厂|车间|生产|制造/, "FaIndustry"], [/仓库|仓储|库存|货架/, "FaWarehouse"],
  [/搬车|汽车|车辆|车型/, "FaCar"], [/运输|物流|发货|交货|配送/, "FaTruck"], [/现场|地面|道路|通道/, "FaRoad"], [/网络|WiFi|无线|信号/i, "FaWifi"],
  [/电池|充电|续航/, "FaBatteryFull"], [/钥匙/, "FaKey"], [/停车|车位|车库/, "FaParking"], [/保密|锁|密码/, "FaLock"],
  [/调查|了解|查|搜索|发现/, "FaSearch"], [/资料|文件|表格|清单/, "FaFolderOpen"], [/设置|配置|系统|软件/, "FaCogs"],
  [/奖励|成绩|业绩|冠军/, "FaMedal"], [/想法|建议|创新|方法/, "FaLightbulb"], [/合作|握手|代理|伙伴/, "FaHandshake"],
  [/海外|国际|全球|出口|外贸/, "FaGlobeAsia"], [/维修|保养|维护|工具|备件/, "FaTools"], [/问题|问答|疑问/, "FaQuestionCircle"],
  [/产品|机器人|设备|机型/, "FaRobot"], [/流程|步骤|路线/, "FaRoute"], [/重量|载重|承载/, "FaWeightHanging"],
];
// 先看小标题；小标题里找不到，再看说明文字（说明文字里的“不能”“风险”这类词不算提醒）
async function iconFor(title, desc, colors, cacheDir) {
  const ALL = RULES.concat(RULES_EN);
  const rule = ALL.find(([re]) => re.test(title)) || ALL.find(([re, , tone]) => tone !== "warn" && re.test(desc || ""));
  if (!rule) return null;
  const [, comp, tone] = rule;
  const color = "#" + (tone === "warn" ? colors.primary : colors.secondary);
  const file = path.join(cacheDir, `${comp}_${color.slice(1)}.png`);
  if (!fs.existsSync(file)) {
    const React = require("react"); const ReactDOMServer = require("react-dom/server"); const sharp = require("sharp"); const fa = require("react-icons/fa");
    if (!fa[comp]) return null;
    const svg = ReactDOMServer.renderToStaticMarkup(React.createElement(fa[comp], { color, size: 256 }));
    fs.mkdirSync(cacheDir, { recursive: true });
    await sharp(Buffer.from(svg)).png().toFile(file);
  }
  return { file, warn: tone === "warn" };
}
module.exports = { iconFor };
