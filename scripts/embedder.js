require('dotenv').config();

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || (process.env.GEMINI_API_KEYS ? process.env.GEMINI_API_KEYS.split(',')[0].trim() : undefined);

// Gemini Embedding Configuration
const GEMINI_MODEL = process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001';

// Dimensionality set to 768 for Gemini embedding models (Google standard)
const EMBEDDING_DIM = parseInt(process.env.EMBEDDING_DIM || '768', 10);

if (!GEMINI_API_KEY) {
    console.error('[EMBEDDER ERROR] GEMINI_API_KEY is not set in environment variables.');
}

/**
 * Calls the Google Gemini Embedding API to generate a vector for the given text.
 * @param {string} text - The text to embed.
 * @param {string} taskType - The task type hint.
 *   Use 'RETRIEVAL_DOCUMENT' when indexing knowledge documents into Qdrant,
 *   'RETRIEVAL_QUERY' when searching Qdrant with user queries.
 * @returns {Promise<number[]>} 768-dimensional float array
 */
async function getEmbedding(text, taskType = 'RETRIEVAL_QUERY') {
    try {
        // Clean text — replace multiple spaces/newlines
        const cleanText = text.replace(/\s+/g, ' ').trim();

        if (!cleanText) {
            console.warn('[EMBEDDER] Empty text received, returning zero vector.');
            return new Array(EMBEDDING_DIM).fill(0);
        }

        if (!GEMINI_API_KEY) {
            throw new Error('GEMINI_API_KEY is missing in environment variables.');
        }

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:embedContent?key=${GEMINI_API_KEY}`;

        const requestBody = {
            model: `models/${GEMINI_MODEL}`,
            content: {
                parts: [{ text: cleanText }]
            },
            taskType: taskType,
            outputDimensionality: EMBEDDING_DIM
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Gemini Embedding API returned status ${response.status}: ${errText}`);
        }

        const resJson = await response.json();

        if (!resJson.embedding || !resJson.embedding.values) {
            throw new Error(`Invalid response structure from Gemini Embedding API: ${JSON.stringify(resJson)}`);
        }

        let vector = resJson.embedding.values;

        // Ensure dimensionality strictly matches EMBEDDING_DIM
        if (vector.length !== EMBEDDING_DIM) {
            console.warn(`[EMBEDDER] Gemini returned ${vector.length} dims instead of ${EMBEDDING_DIM}. Truncating and L2-normalizing...`);
            vector = vector.slice(0, EMBEDDING_DIM);
            const sumSq = vector.reduce((sum, val) => sum + val * val, 0);
            const norm = Math.sqrt(sumSq) || 1;
            vector = vector.map(val => val / norm);
        }

        return vector;

    } catch (error) {
        console.error('[EMBEDDER ERROR] Embedding generation failed:', error.message);
        throw error;
    }
}

/**
 * Generates a document embedding (for indexing into Qdrant).
 * @param {string} text
 * @returns {Promise<number[]>}
 */
async function getDocumentEmbedding(text) {
    return getEmbedding(text, 'RETRIEVAL_DOCUMENT');
}

/**
 * Generates a query embedding (for searching Qdrant).
 * @param {string} text
 * @returns {Promise<number[]>}
 */
async function getQueryEmbedding(text) {
    return getEmbedding(text, 'RETRIEVAL_QUERY');
}

module.exports = {
    getEmbedding,
    getDocumentEmbedding,
    getQueryEmbedding,
    EMBEDDING_DIM,
    GEMINI_MODEL
};
