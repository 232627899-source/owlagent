export interface EmbeddingItem { index?: number; embedding?: number[] }

/** 方舟和 Kinfra 将多模态 input 融合为一个向量。不同知识片段要分开提交。 */
export function embeddingApi(remote: { baseURL: string; model: string }) {
  const model = remote.model;
  const base = remote.baseURL.replace(/\/+$/, '');
  const multimodal = /^(?:doubao-embedding-vision-\d{6}|kinfra-vl-embedding-(?:2b|8b))$/i.test(model);
  return {
    url: base + (multimodal ? '/embeddings/multimodal' : '/embeddings'),
    single: multimodal,
    body: (texts: string[]) => {
      if (multimodal && texts.length !== 1) throw new Error('多模态向量需要单独提交每个片段');
      return JSON.stringify({ model, input: multimodal ? [{ type: 'text', text: texts[0] }] : texts });
    },
    items: (data?: EmbeddingItem[] | EmbeddingItem) =>
      Array.isArray(data) ? data : multimodal && data?.embedding ? [data] : [],
  };
}

export function validVector(values?: number[]): values is number[] {
  return Array.isArray(values) && values.length > 0 &&
    values.every(v => Number.isFinite(v) && Number.isFinite(Math.fround(v))) && values.some(v => Math.fround(v) !== 0);
}
