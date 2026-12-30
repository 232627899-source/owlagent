const names = ['灵刻大模型', '云端服务', '团队共享', '本地部署', '研发测试·超长的服务商名称用于验证小屏幕']
const roots = ['Gem', 'TT', 'Kimi', 'Qwen', 'DeepSeek', 'GLM', 'Mistral', 'Llama']
const flavors = ['Pro','Flash','Lite','Plus','Vision','Max','Chat','Ultra']
const same = 'tt-6.2-astra'
const longModel = 'org/long-model-name-distilled-qwen3-32b-instruct-20260901-full-context-512K'
function getGroups(counts) {
  return counts.map((n,i) => ({
    id: 'p' + i, name: names[i] || '测试服务商 ' + i, type: i === 3 ? 'ollama' : 'openai-compatible',
    models: [same, longModel, 'gem-4-carbon', 'kimi-k3', 'tt-6-luna', 'tt-6.1-terra', 'gem-3.8-flash',
             'Qwen3.5-397B-A17B', 'DeepSeek-V3.2', 'GLM-5-Air', 'Qwen3-Coder', 'DeepSeek-R1']
      .concat(Array.from({ length: n }, (_, k) => roots[k % roots.length] + '-' + (Math.floor(k / 16) + 2) + '.' + (k%9) + '-' + flavors[(k + i*3)%flavors.length]))
      .slice(0,n),
  }))
}
export { names, same, getGroups }
