require('dotenv').config();

/**
 * Direct passage ranker.
 * Returns vector search results ranked by similarity score.
 * 
 * @param {string} query - The search query.
 * @param {Array<{text: string, source: string, score: number}>} passages - The list of passages.
 * @param {number} limit - Maximum number of passages to return.
 * @returns {Promise<Array<{text: string, source: string, score: number}>>}
 */
async function rerankPassages(query, passages, limit = 3) {
    if (!passages || passages.length === 0) {
        return [];
    }
    return passages.slice(0, limit);
}

module.exports = {
    rerankPassages
};
