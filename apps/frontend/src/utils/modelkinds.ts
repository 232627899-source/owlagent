// 仅引入不依赖 Node 的模型分类和匹配规则。
export { mediaInputs } from '../../../backend/src/models/relay-catalog.js';
export {
  IMG_RE, VIDEO_RE, THREED_RE, VOICE_RE, ASR_RE, MUSIC_RE, EMBED_RE, RERANK_RE,
  modelPurposes, modelFitsRole, modelRouteIssue, hasRoleModel, pickRoleModel, resolveTranslationDefault, type UsageRole,
} from '../../../backend/src/models/model-kinds.js';
