// js/ocr.js — OCR 识别客户端：调用后端 /api/ocr（本地 Tesseract 优先，可选云端）
//
// 后端只返回「文字 + 候选信息」，卡号/版本/评级由前端人工确认，绝不自动提交。
// 识别失败时抛错，由调用方（import.js）提示用户改用手动录入，绝不伪造结果。
window.OCR = (function () {
  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(file);
    });
  }

  /**
   * @param {File|Blob} image 待识别图片
   * @param {Object} [opts] { langs: 'jpn,eng' | 'chi_sim,eng' | …, provider: 'local' | 'cloud' }
   * @returns {Promise<Object>} 识别结果：
   *   { engine, raw_text, card_number, card_number_candidates, price, price_candidates,
   *     currency, variant, rarity, condition, source_name, confidence, review, needsReview, matches }
   */
  async function recognizeImage(image, opts) {
    opts = opts || {};
    const dataUrl = await readAsDataURL(image);
    const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    if (!m) throw new Error('无法解析图片数据');

    const res = await fetch('/api/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: m[2],
        mime: m[1],
        langs: opts.langs || 'jpn,eng',
        provider: opts.provider || 'local',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || ('识别失败 (' + res.status + ')'));
    return data;
  }

  return { recognizeImage };
})();
