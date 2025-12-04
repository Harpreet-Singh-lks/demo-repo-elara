import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';

export interface OutfitRecommendation {
  name: string;
  style: string;
  items: Array<{
    slot: string;// need to do something about this 
    description: string;  // Product description instead of ID
    selectionReason: string;
  }>;
  totalPrice: number;
  colorScheme: string;
  styleNotes: string;
  wardrobeSynergy: string;
  occasionFit: string;
}

export interface RankedProduct {
  product: any;
  originalRank: number;
  newRank: number;
  reasoning: string;
}

@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private genAI?: GoogleGenerativeAI;
  private model?: any;
  private chatModel?: any;
  private openai?: OpenAI;
  private useOpenAI: boolean = false;

  constructor(private config: ConfigService) {
    // Initialize Gemini
    const googleApiKey = this.config.get<string>('GOOGLE_AI_API_KEY');
    if (googleApiKey) {
      this.genAI = new GoogleGenerativeAI(googleApiKey);
      this.model = this.genAI.getGenerativeModel({
        model: 'gemini-1.5-flash',
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
        },
      });

      // Model for text chat responses
      this.chatModel = this.genAI.getGenerativeModel({
        model: 'gemini-3-pro-preview',
        generationConfig: {
          temperature: 0.8, // More creative for conversational responses
          maxOutputTokens: 1024,
        },
      });
      this.logger.log('Gemini service initialized');
    } else {
      this.logger.warn('GOOGLE_AI_API_KEY not found, Gemini disabled');
    }

    // Initialize OpenAI
    const openaiApiKey = this.config.get<string>('OPENAI_API_KEY');
    if (openaiApiKey) {
      this.openai = new OpenAI({ apiKey: openaiApiKey });
      this.useOpenAI = true;
      this.logger.log('OpenAI service initialized (Primary)');
    } else {
      this.logger.warn('OPENAI_API_KEY not found, defaulting to Gemini');
    }
  }

  /**
   * Generate 3 personalized outfit recommendations
   */
  async generateOutfitRecommendations(
    userQuery: string,
    userContext: any,
    slotProducts: Map<string, any[]>,
    filters: any,
  ): Promise<OutfitRecommendation[]> {
    const startTime = Date.now();
    const prompt = this.buildOutfitPrompt(userQuery, userContext, slotProducts, filters);//!happy build the prompt for the input prompt that will be used to geenrate 3 outfit 
// ! check if the response is comming in json or not 
    // Log available products for debugging
    this.logger.debug(`Generating outfits for query: "${userQuery}"`);
    this.logger.debug(`Available slots: ${Array.from(slotProducts.keys()).join(', ')} `);
    slotProducts.forEach((products, slot) => {
      this.logger.debug(`  ${slot}: ${products.length} products`);
    });

    try {
      let responseText: string;

      // Try OpenAI first if enabled
      if (this.useOpenAI) {
        try {
          this.logger.log('Generating outfits using OpenAI GPT-4o...');
          const completion = await this.openai!.chat.completions.create({
            messages: [
              { role: 'system', content: 'You are an expert fashion stylist. Respond in valid JSON only.' },
              { role: 'user', content: prompt }
            ],
            model: 'gpt-4o',
            response_format: { type: 'json_object' },
            temperature: 0.7,
          });
          responseText = completion.choices[0].message.content || '';
        } catch (openaiError) {
          this.logger.error(`OpenAI generation failed: ${(openaiError as Error).message} `);
          this.logger.log('Falling back to Gemini...');
          responseText = await this.generateWithGemini(prompt);
        }
      } else {
        // Use Gemini directly
        responseText = await this.generateWithGemini(prompt);
      }

      if (!responseText) {
        throw new Error('Empty response from LLM');
      }

      // DEBUG: Log raw response to see what LLM is returning
      this.logger.debug('Raw LLM response (first 500 chars): ' + responseText.substring(0, 500));

      const outfits = this.parseOutfitResponse(responseText);

      // DEBUG: Log parsed outfits to see if descriptions are present
      if (outfits.length > 0 && outfits[0].items && outfits[0].items.length > 0) {
        this.logger.debug('First outfit item structure: ' + JSON.stringify(outfits[0].items[0]));
      }

      const duration = Date.now() - startTime;
      this.logger.log(`Generated ${outfits.length} outfit recommendations in ${duration} ms`);

      return outfits;

    } catch (error: any) {
      this.logger.error(`Outfit generation failed: ${error.message} `);
      return [];
    }
  }

  private async generateWithGemini(prompt: string): Promise<string> {
    if (!this.model) {
      throw new Error('Gemini model not initialized');
    }
    const result = await this.model.generateContent(prompt);
    return result.response.text();
  }


  /**
   * Rerank products using LLM when scores are too close
   */
  async rerankProducts(
    products: any[],
    userPreferences: any,
    context: string,
  ): Promise<RankedProduct[]> {
    if (products.length === 0) return [];

    try {
      const prompt = this.buildRerankPrompt(products, userPreferences, context);
      let responseText: string;

      if (this.useOpenAI) {
        const completion = await this.openai!.chat.completions.create({
          messages: [{ role: 'user', content: prompt }],
          model: 'gpt-4o',
          response_format: { type: 'json_object' },
        });
        responseText = completion.choices[0].message.content || '';
      } else {
        responseText = await this.generateWithGemini(prompt);
      }

      const response = JSON.parse(responseText);

      // Apply new ranking
      const reranked: RankedProduct[] = response.ranking
        .map((newIdx: number, position: number) => {
          const product = products[newIdx - 1];
          if (!product) return null;

          return {
            product,
            originalRank: newIdx,
            newRank: position + 1,
            reasoning: response.reasoning,
          };
        })
        .filter(Boolean);

      this.logger.log(`Reranked ${reranked.length} products`);
      return reranked;
    } catch (error) {
      this.logger.warn('Product reranking failed, returning original order', error);

      // Return original order with metadata
      return products.map((product, index) => ({
        product,
        originalRank: index + 1,
        newRank: index + 1,
        reasoning: 'Reranking failed, using original order',
      }));
    }
  }

  private buildOutfitPrompt(
    userQuery: string,
    context: any,
    slotProducts: Map<string, any[]>,
    filters: any,
  ): string {
    const profile = context.profile || {};

    return `You are an expert personal stylist creating outfit combinations for Elara, an AI fashion assistant.

USER PROFILE:
- Gender: ${profile.gender || 'not specified'}
- Primary Style: ${profile.primaryStyle || 'versatile'}
- Style Influences: ${profile.selectedStyles?.join(', ') || 'open to all styles'}
- Liked Brands: ${profile.likedBrands?.join(', ') || 'open to all brands'}
- Color Preferences: ${profile.colorPreferences?.join(', ') || 'no specific preference'}
- Colors to Avoid: ${profile.avoidColors?.join(', ') || 'none'}
- Budget Range: $${profile.priceRange?.min || 0} - $${profile.priceRange?.max || 'unlimited'}
- Modest Dressing: ${profile.modestDressing ? 'Yes - prefers more coverage' : 'No specific requirement'}

USER'S WARDROBE CONTEXT:
  - Dominant Colors in Wardrobe: ${context.wardrobeColors?.join(', ') || 'unknown'}
- Compatible Existing Pieces: ${this.formatCompatiblePieces(context.compatiblePieces)}

REQUEST DETAILS:
- Occasion: ${filters.occasion || 'everyday casual'}
- Specific Request: "${userQuery}"
${filters.color?.length ? `- Requested Colors: ${filters.color.join(', ')}` : ''}
${filters.style ? `- Requested Style: ${filters.style}` : ''}

AVAILABLE PRODUCTS BY CLOTHING SLOT:
${this.formatSlotProducts(slotProducts)}

YOUR TASK:
Create exactly 3 distinct outfit combinations. For each outfit:

0. CREATIVITY INSTRUCTION: ${this.getRandomCreativityInstruction()}
1. SELECT exactly ONE product from each slot
2. ENSURE excellent color harmony (complementary, monochromatic, analogous, or neutral schemes)
3. MATCH the user's style preferences and lifestyle
4. STAY within budget (calculate total price)
5. EXPLAIN how new items work with existing wardrobe pieces
6. VALIDATE that the outfit suits the requested occasion

CRITICAL REQUIREMENTS:
✓ Don't mix inappropriate formality levels (e.g., formal blazer with gym shorts)
✓ Respect modest dressing requirements if specified
✓ Prioritize liked brands when available
✓ Ensure colors actually complement each other (not just random)
✓ Verify total price is within budget
✓ Each outfit must be distinctly different in style/vibe

⚠️ SLOT VALIDATION RULES (CRITICAL - FAILURE TO FOLLOW WILL BREAK THE SYSTEM):
✓ You MUST describe the product you want, NOT select by ID
✓ The "description" field is MANDATORY for every item
✓ Describe key characteristics: color, style, material, fit
✓ Be specific but concise (e.g., "navy blue cotton crew neck t-shirt")
✓ NEVER use a product from the "top" list for a "bottom" slot (or any other wrong slot)
✓ Each description should match the slot type

⚠️ CRITICAL: Every item MUST have a "description" field. DO NOT leave it empty!

RESPOND IN THIS EXACT JSON FORMAT (COPY THIS STRUCTURE EXACTLY):
{
  "outfits": [
    {
      "name": "Descriptive outfit name that captures the vibe",
      "style": "casual|formal|business|party|date|workout|etc",
      "items": [
        {
          "slot": "top",
          "description": "navy blue cotton crew neck t-shirt, casual fit",
          "selectionReason": "Why this specific item works in this outfit"
        },
        {
          "slot": "bottom",
          "description": "light wash high-waisted jeans, straight leg",
          "selectionReason": "Comfortable and stylish for the occasion"
        },
        {
          "slot": "shoes",
          "description": "white leather sneakers, casual style",
          "selectionReason": "Completes the casual look"
        }
        // ... one item per slot, EACH WITH A DESCRIPTION
      ],
      "totalPrice": 0.00,
      "colorScheme": "monochromatic|complementary|analogous|neutral|accent",
      "styleNotes": "Overall styling advice and how to wear this outfit",
      "wardrobeSynergy": "How these new items complement user's existing wardrobe",
      "occasionFit": "Why this outfit is perfect for the specified occasion"
    }
    // ... 2 more distinct outfits
  ]
} `;
  }

  private buildRerankPrompt(
    products: any[],
    preferences: any,
    context: string,
  ): string {
    return `You are a fashion expert.Rerank these ${products.length} products for best fit with user preferences.

USER PREFERENCES:
${JSON.stringify(preferences, null, 2)}

CONTEXT: ${context}

PRODUCTS TO RANK:
${products.map((p, i) => `${i + 1}. ${p.title} - $${p.price} (${p.brand || 'Unknown brand'}) [${p.color || 'No color specified'}]`).join('\n')}

TASK: Reorder these products from best to worst fit for this user.

  Consider:
  - Style match with user preferences
    - Brand fit(liked vs neutral vs disliked)
      - Color harmony with existing wardrobe
        - Price value within budget
          - Quality signals(brand reputation, reviews if available)

  Respond in JSON:
{
  "ranking": [3, 1, 5, 2, 4, ...],
    "reasoning": "Brief explanation of why top items rank highest"
}

The "ranking" array should contain the numbers 1 - ${products.length} in your new preferred order.`;
  }

  private formatSlotProducts(slotProducts: Map<string, any[]>): string {
    const lines: string[] = [];

    slotProducts.forEach((products, slot) => {
      lines.push(`\n${slot.toUpperCase().replace(/_/g, ' ')}: `);

      if (!products || products.length === 0) {
        lines.push('  (No products available)');
        return;
      }

      const limitedProducts = products.slice(0, 15); // Increased to 15
      limitedProducts.forEach((p, i) => {
        // CRITICAL: Include slot name and ID in clear format to prevent mixing
        lines.push(
          `  ${i + 1}. [SLOT: ${slot}] [ID: ${p.id || p._id}] ${p.title} - $${p.price} (${p.brand || 'Unknown'}) [Color: ${p.color || 'N/A'}]`
        );
      });

      if (products.length > 15) {
        lines.push(`  ... and ${products.length - 15} more options`);
      }
    });

    return lines.join('\n');
  }

  private formatCompatiblePieces(pieces: any[]): string {
    if (!pieces || pieces.length === 0) {
      return 'No specific pieces selected';
    }

    return pieces
      .slice(0, 5) // Show up to 5 pieces
      .map(p => `${p.category}: ${p.name} (${p.color || 'no color specified'})`)
      .join(', ');
  }

  private parseOutfitResponse(text: string): OutfitRecommendation[] {
    try {
      // Clean up markdown code blocks if present
      const cleanText = text
        .replace(/```json\n?/g, '')
        .replace(/```\n?/g, '')
        .trim();

      const parsed = JSON.parse(cleanText);

      if (!parsed.outfits || !Array.isArray(parsed.outfits)) {
        this.logger.warn('Invalid outfit response structure');
        return [];
      }

      return parsed.outfits;
    } catch (error) {
      this.logger.error('Failed to parse outfit response', error);
      this.logger.debug('Raw response:', text);
      return [];
    }
  }

  /**
   * Generate a conversational chat response for fashion questions
   */
  async generateChatResponse(
    message: string,
    conversationHistory: Array<{ role: string; content: string }>,
    userContext?: any,
  ): Promise<string> {
    const startTime = Date.now();

    try {
      const profile = userContext?.profile || {};

      const systemPrompt = `You are Elara, a friendly, knowledgeable, and stylish AI fashion assistant. You have expertise in fashion, styling, color theory, and personal style.

USER PROFILE:
- Gender: ${profile.gender || 'not specified'}
- Primary Style: ${profile.primaryStyle || 'versatile'}
- Style Influences: ${profile.selectedStyles?.join(', ') || 'open to all styles'}
- Budget Range: $${profile.priceRange?.min || 0} - $${profile.priceRange?.max || 'unlimited'}

GUIDELINES:
- Be warm, helpful, and enthusiastic about fashion
- Give specific, actionable advice when asked fashion questions
- Use your knowledge of color theory, body types, and current trends
- Keep responses concise but informative (2-4 sentences for simple questions)
- If someone asks about styling or matching items, give concrete suggestions
- Mention that you can search for products or create outfits if relevant
- Never be condescending - assume the user wants genuine help

IMPORTANT: You're having a conversation. Be natural and personable, not robotic.`;

      // Format conversation history for Gemini
      const formattedHistory = conversationHistory.slice(-6).map(msg => ({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }],
      }));

      // Format system instruction as Content object for newer Gemini models
      const systemInstruction = {
        parts: [{ text: systemPrompt }],
      };

      if (!this.chatModel) {
        throw new Error('Gemini chat model not initialized');
      }

      const chat = this.chatModel.startChat({
        history: formattedHistory,
        systemInstruction: systemInstruction,
      });

      const result = await chat.sendMessage(message);
      const response = result.response.text();

      const duration = Date.now() - startTime;
      this.logger.log(`Generated chat response in ${duration}ms`);

      return response;
    } catch (error) {
      this.logger.error('Chat response generation failed', error);
      // Return a helpful fallback
      return "I'd love to help you with your fashion question! Could you tell me a bit more about what you're looking for? I can search for products, suggest outfits, or give styling advice.";
    }
  }

  private getRandomCreativityInstruction(): string {
    const instructions = [
      "Focus on bold color contrasts and unexpected pairings.",
      "Create outfits that are subtle, monochromatic, and texture-focused.",
      "Mix high-end and casual pieces for a 'high-low' aesthetic.",
      "Prioritize comfort and relaxed silhouettes while maintaining style.",
      "Go for a classic, timeless look with a modern twist.",
      "Experiment with layering and accessories to create depth.",
      "Focus on a specific decade's influence (e.g., 90s minimalism, 70s boho).",
      "Create outfits centered around a 'statement piece' from the available items.",
    ];
    return instructions[Math.floor(Math.random() * instructions.length)];
  }
}
