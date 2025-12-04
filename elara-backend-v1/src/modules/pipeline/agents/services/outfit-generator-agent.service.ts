import { Injectable, Logger } from '@nestjs/common';
import { GeminiService } from '../../infrastructure/llm/gemini.service';
import { SearchOrchestratorService } from '../../search/search-orchestrator.service';
import { buildSearchQuery, SearchQuery } from '../../search/dto/search-query.dto';
import { Product } from '../../search/dto/product.dto';
import { AgentResponse, ResponseType } from '../dto/chat-message.dto';
import { RoutingDecision } from './intent-router.service';
import {
  OutfitRecommendationScoringService,
  ScoringContext,
} from '../../outfit-scoring/services/outfit-recommendation-scoring.service';

/**
 * Outfit Generator Agent
 *
 * Creates complete outfit recommendations using AI.
 * Combines SearchOrchestrator for product discovery with
 * Gemini for intelligent outfit combination.
 *
 * ENHANCED: Now follows Python pipeline pattern:
 * - Returns exactly 3 outfits
 * - Each outfit has 5-6 items (men) or 7-8 items (women)
 * - Mandatory accessories (2-3 for men, 4-5 for women)
 * - Uses deterministic scoring matrix
 *
 * Workflow:
 * 1. Search for products in each clothing slot
 * 2. Group products by slot (top, bottom, shoes, accessories, etc.)
 * 3. Use Gemini to generate 3 outfit combinations
 * 4. Score each outfit using deterministic scoring matrix
 * 5. Format and present to user (sorted by score)
 */
@Injectable()
export class OutfitGeneratorAgentService {
  private readonly logger = new Logger(OutfitGeneratorAgentService.name);

  // Minimum items per outfit (men: 5-6, women: 7-8)
  private readonly MIN_ITEMS_MEN = 5;
  private readonly MIN_ITEMS_WOMEN = 7;
  private readonly TARGET_OUTFITS = 3;

  // Clothing slots for outfit building - ENHANCED with accessories
  private readonly CLOTHING_SLOTS = [
    'top',
    'bottom',
    'dress',
    'shoes',
    'outerwear',
    'accessories',
  ];

  // Accessory types for men and women
  private readonly ACCESSORY_TYPES_MEN = ['watch', 'belt', 'sunglasses', 'bag', 'hat'];
  private readonly ACCESSORY_TYPES_WOMEN = ['bag', 'jewelry', 'sunglasses', 'belt', 'scarf', 'watch'];

  constructor(
    private geminiService: GeminiService,
    private searchOrchestrator: SearchOrchestratorService,
    private scoringService: OutfitRecommendationScoringService,
  ) { }

  /**
   * Generate outfit recommendations
   * ENHANCED: Now returns exactly 3 outfits with 5-6 items each, scored and ranked
   */
  async execute(
    message: string,
    routing: RoutingDecision,
    userContext?: any,
  ): Promise<AgentResponse> {
    const startTime = Date.now();
    this.logger.log(
      `Starting outfit generation for: "${message}" with ${routing.filters.length} filters`,
    );

    try {
      // Determine user gender and minimum items
      const gender = userContext?.profile?.gender?.toLowerCase() === 'male' ? 'men' : 'women';
      const minItems = gender === 'men' ? this.MIN_ITEMS_MEN : this.MIN_ITEMS_WOMEN;
      this.logger.log(`Gender: ${gender}, Min items: ${minItems}`);
      // Step 1: Search for products in each slot
      const slotProducts = await this.searchProductsBySlot(message, routing.filters, userContext);
      this.logger.log(`Slot products: ${JSON.stringify(slotProducts)}`);
      // Check if we have products in each required slot
      const missingSlots = this.CLOTHING_SLOTS.filter((slot) => { 
        const products = slotProducts.get(slot);
        return !products || products.length === 0;
      });

      if (missingSlots.length > 0) {
        this.logger.warn(`Missing products for slots: ${missingSlots.join(', ')}`);
        return this.buildInsufficientProductsResponse();
      }

      // Step 2: Generate outfit combinations using OpenAI GPT-4o (with Gemini fallback)
      // The GeminiService uses OpenAI as primary if OPENAI_API_KEY is configured
      // Shuffle products to ensure diversity in selection
      this.shuffleSlotProducts(slotProducts);

      let outfits = await this.geminiService.generateOutfitRecommendations(
        message,
        userContext,
        slotProducts,
        routing.filters,
      );

      if (outfits.length === 0) {
        return this.buildNoOutfitsResponse();
      }

      // Step 3: Ensure we have exactly 3 outfits with proper item counts
      outfits = this.ensureCompleteOutfits(outfits, slotProducts, minItems, gender);

      // Step 4: Score and rank outfits using deterministic scoring matrix
      const scoringContext = this.buildScoringContext(userContext, routing.filters);
      const scoredOutfits = this.scoringService.scoreAndRankOutfits(
        outfits.map((o: any) => ({
          ...o,
          items: (o.items || []).map((item: any) => {
            const slotName = item.slot || item.category;
            const products = slotProducts.get(slotName) || [];
            const product = products.find(
              (p) => p.id === item.productId || p.sourceId === item.productId,
            );
            return {
              slot: slotName,
              description: item.description,  // CRITICAL: Preserve description for matching
              name: product?.title || item.productId || item.description,
              source: product?.retailer || 'Unknown',
              retailer: product?.retailer || 'Unknown',
              price: product?.price
                ? { value: product.price, currency: product.currency || 'USD' }
                : undefined,
              selectionReason: item.selectionReason,  // Also preserve selection reason
            };
          }),
        })),
        scoringContext,
      );

      // Step 5: Take top 3 outfits
      const top3Outfits = scoredOutfits.slice(0, this.TARGET_OUTFITS);

      this.logger.log(
        `Generated ${top3Outfits.length} outfits, scores: ${top3Outfits.map((o) => o.score).join(', ')}`,
      );

      // Step 6: Format response (pass slotProducts for product lookup)
      const response = this.formatOutfitResponse(message, top3Outfits, slotProducts);

      // Add metadata
      response.metadata = {
        intent: routing.intent,
        confidence: routing.confidence,
        agentUsed: 'outfit_generator',
        processingTime: Date.now() - startTime,
        outfitCount: top3Outfits.length,
        scores: top3Outfits.map((o) => o.score),
      };

      this.logger.log(
        `Generated ${top3Outfits.length} scored outfits in ${Date.now() - startTime}ms`,
      );

      return response;
    } catch (error) {
      this.logger.error(
        `Outfit generation failed: ${(error as Error).message}`,
      );

      return {
        message: "I'm having trouble creating outfits right now. Let me show you individual products instead.",
        type: ResponseType.ERROR,
        metadata: {
          intent: routing.intent,
          confidence: routing.confidence,
          agentUsed: 'outfit_generator',
          processingTime: Date.now() - startTime,
        },
      };
    }
  }

  /**
   * Build scoring context from user context and filters
   */
  private buildScoringContext(userContext: any, filters: any): ScoringContext {
    return {
      session: {
        occasion: filters?.occasion || userContext?.occasion || 'casual',
        vibe: filters?.vibe || userContext?.vibe || 'casual',
        location: userContext?.location,
      },
      user_profile: {
        gender: userContext?.gender,
        skin_tone: userContext?.skin_tone,
        body_type: userContext?.body_type,
        fit_pref: userContext?.fit_pref,
        color_prefs: userContext?.color_prefs || [],
        brand_prefs: userContext?.brand_prefs || [],
      },
      derived: {
        temp_band: this.deriveTempBand(userContext?.weather),
        rain: userContext?.weather?.precipitation > 0,
      },
      constraints: {
        budget: {
          soft_cap: filters?.maxPrice || userContext?.budget?.soft_cap || 150,
          hard_cap: (filters?.maxPrice || 150) * 2,
        },
      },
      trend_tags: [
        { tag: 'minimalist', w: 0.5 },
        { tag: 'neutral', w: 0.5 },
        { tag: 'relaxed-fit', w: 0.3 },
        { tag: 'linen', w: 0.3 },
      ],
    };
  }

  /**
   * Derive temperature band from weather data
   */
  private deriveTempBand(weather: any): 'cold' | 'cool' | 'mild' | 'warm' {
    const temp = weather?.temp_c || weather?.temperature || 20;
    if (temp <= 10) return 'cold';
    if (temp <= 18) return 'cool';
    if (temp <= 24) return 'mild';
    return 'warm';
  }

  /**
   * Ensure outfits have minimum required items
   * Adds accessories if needed to meet minimum
   */
  private ensureCompleteOutfits(
    outfits: any[],
    slotProducts: Map<string, Product[]>,
    minItems: number,
    gender: string,
  ): any[] {
    const accessoryTypes = gender === 'women'
      ? this.ACCESSORY_TYPES_WOMEN
      : this.ACCESSORY_TYPES_MEN;

    return outfits.map((outfit, index) => {
      const items = outfit.items || [];

      // If outfit doesn't have enough items, add accessories
      if (items.length < minItems) {
        const accessories = slotProducts.get('accessories') || [];
        const accessoriesNeeded = minItems - items.length;

        // Add random accessories that aren't already in the outfit
        const existingIds = new Set(items.map((i: any) => i.productId));
        const availableAccessories = accessories.filter(
          (a) => !existingIds.has(a.id),
        );

        for (let i = 0; i < accessoriesNeeded && i < availableAccessories.length; i++) {
          const acc = availableAccessories[i];
          items.push({
            slot: 'accessory',
            productId: acc.id,
            selectionReason: 'Added to complete outfit',
          });
        }

        this.logger.debug(
          `Added ${Math.min(accessoriesNeeded, availableAccessories.length)} accessories to outfit ${index + 1}`,
        );
      }

      return { ...outfit, items };
    });
  }

  /**
   * Search for products in each clothing slot
   * CRITICAL: Uses slot-specific search terms for relevant results
   */
  private async searchProductsBySlot(
    query: string,
    filters: any,
    userContext?: any,
  ): Promise<Map<string, Product[]>> {
    const slotProducts = new Map<string, Product[]>();

    // Determine which slots to search based on query
    const slotsToSearch = this.determineSlotsToSearch(query, filters);

    this.logger.debug(`Searching slots sequentially: ${slotsToSearch.join(', ')}`);

    // CRITICAL: Search slots SEQUENTIALLY (one at a time) instead of in parallel
    // This prevents query object mutation issues when multiple searches run simultaneously
    // Order: top → bottom → shoes → outerwear → accessories
    for (const slot of slotsToSearch) {
      try {
        const slotSearchTerms = this.buildSlotSearchTerms(slot, filters, userContext);

        this.logger.log(`[SLOT SEARCH] Slot: "${slot}" | Search terms: "${slotSearchTerms}"`);

        // CRITICAL: Create query with COMPLETELY NEW STRINGS (force memory allocation)
        // Use string concatenation to force new string objects
        const isolatedTerms = '' + slotSearchTerms + '';
        const isolatedSlot = '' + slot + '';
        
        const slotQuery = buildSearchQuery(
          isolatedTerms,
          {
            gender: userContext?.profile?.gender || filters.gender,
            priceRange: {
              min: filters.minPrice,
              max: filters.maxPrice,
            },
          },
          userContext,
        );
        
        // Set fields using forced string allocation
        slotQuery.itemType = isolatedSlot;
        slotQuery.category = isolatedSlot;
        slotQuery.limit = 15;
        slotQuery.timestamp = new Date(Date.now() + Math.random()); // Unique timestamp

        // Verify terms
        if (slotQuery.terms !== slotSearchTerms) {
          this.logger.error(`[SLOT SEARCH] ⚠️ Terms mismatch for slot "${slot}" | Expected: "${slotSearchTerms}" | Got: "${slotQuery.terms}"`);
          slotQuery.terms = slotSearchTerms;
        }

        this.logger.log(
          `[SLOT SEARCH] Executing search for slot "${slot}" with query:`,
          JSON.stringify({
            terms: slotQuery.terms,
            itemType: slotQuery.itemType,
            category: slotQuery.category,
          })
        );

        // CRITICAL: Create COMPLETELY ISOLATED query with NO shared references
        // Use a function scope to ensure isolation
        const createIsolatedQuery = (source: SearchQuery): SearchQuery => {
          // Create NEW strings by concatenation (forces new memory allocation)
          return {
            terms: (' ' + source.terms).trim(),
            category: (' ' + source.category).trim(),
            itemType: (' ' + source.itemType).trim(),
            gender: source.gender,
            occasion: source.occasion,
            style: source.style ? (' ' + source.style).trim() : undefined,
            limit: Number(source.limit),
            offset: Number(source.offset || 0),
            timestamp: new Date(Date.now()),
            minPrice: source.minPrice,
            maxPrice: source.maxPrice,
          };
        };

        const isolatedQuery = createIsolatedQuery(slotQuery);
        
        // Log the isolated query
        this.logger.log(
          `[SLOT SEARCH] Created isolated query for orchestrator:`,
          JSON.stringify({
            terms: isolatedQuery.terms,
            category: isolatedQuery.category,
            itemType: isolatedQuery.itemType,
          })
        );

        // CRITICAL: Wait for ALL async operations to complete before next slot
        const results = await this.searchOrchestrator.search(
          isolatedQuery,
          userContext,
        );

        // CRITICAL: Add delay to ensure previous search's async callbacks have finished
        await new Promise(resolve => setTimeout(resolve, 100));

        if (results.products.length > 0) {
          const sampleTitles = results.products.slice(0, 3).map(p => p.title).join('" | "');
          this.logger.log(`[SLOT SEARCH] Slot "${slot}": found ${results.products.length} products. Samples: "${sampleTitles}"`);

          const validatedProducts = this.validateSlotProducts(slot, results.products);
          slotProducts.set(slot, validatedProducts);

          if (validatedProducts.length < results.products.length) {
            this.logger.warn(`[SLOT SEARCH] Filtered out ${results.products.length - validatedProducts.length} mismatched products from slot "${slot}"`);
          }
        } else {
          this.logger.warn(`[SLOT SEARCH] Slot "${slot}": no products found`);
        }
      } catch (error) {
        this.logger.error(
          `[SLOT SEARCH] Failed to search slot ${slot}: ${(error as Error).message}`,
        );
      }
    }

    return slotProducts;
    
  }

  /**
   * Build slot-specific search terms based on the occasion and style
   * CRITICAL: Uses ONLY category-specific keywords to prevent cross-contamination
   */
  private buildSlotSearchTerms(slot: string, filters: any, userContext?: any): string {
    const gender = userContext?.profile?.gender?.toLowerCase() === 'male' ? 'men' : 'women';

    // Simple, direct category terms - NO occasion mixing
    const slotTerms: Record<string, string> = {
      top: `${gender} shirt blouse top tee`,
      bottom: `${gender} pants jeans trousers skirt`,
      dress: `${gender} dress gown`,
      shoes: `${gender} shoes sneakers boots heels`,
      outerwear: `${gender} jacket coat blazer cardigan`,
      accessories: `${gender} bag purse handbag tote`,
      jewelry: `${gender} jewelry necklace earrings bracelet`,
      clutch: `${gender} clutch evening bag`,
    };

    return slotTerms[slot] || `${gender} ${slot}`;
  }

  /**
   * Determine which slots to search based on query and filters
   * CRITICAL: Check for dress/gown FIRST before occasion to ensure correct slots
   */
  private determineSlotsToSearch(query: string, filters: any): string[] {
    const queryLower = query.toLowerCase();
    const itemType = (filters.itemType || '').toLowerCase();

    // CRITICAL: Check for dress/gown FIRST - these are complete garments
    // Must check before occasion because "cocktail dress for event" has both
    const isDressRequest =
      queryLower.includes('dress') ||
      queryLower.includes('gown') ||
      itemType.includes('dress') ||
      itemType.includes('gown');

    if (isDressRequest) {
      this.logger.debug('Detected dress request - searching dress, shoes, accessories, jewelry');
      return ['dress', 'shoes', 'accessories', 'jewelry', 'clutch'];
    }

    // If specific occasion without dress, search separates
    if (filters.occasion) {
      this.logger.debug(`Occasion "${filters.occasion}" - searching separates`);
      return ['top', 'bottom', 'shoes', 'outerwear', 'accessories'];
    }

    // Default: top, bottom, shoes + accessories (for complete outfits)
    return ['top', 'bottom', 'shoes', 'accessories'];
  }

  /**
   * Format outfit response
   * Maps to Python frontend expected format for compatibility
   */
  private formatOutfitResponse(
    query: string,
    outfits: any[],
    slotProducts: Map<string, Product[]>,
  ): AgentResponse {
    const message = this.generateOutfitMessage(outfits.length);

    return {
      message,
      type: ResponseType.OUTFIT_RECOMMENDATIONS,
      data: {
        outfits: outfits.map((outfit, index) => this.formatOutfit(outfit, index, slotProducts)),
        query,
      },
      suggestedActions: [
        {
          label: 'Save favorite',
          action: 'save_outfit',
        },
        {
          label: 'Modify outfit',
          action: 'modify_outfit',
        },
        {
          label: 'Create more outfits',
          action: 'generate_more',
        },
      ],
    };
  }

  /**
   * Generate natural outfit message
   */
  private generateOutfitMessage(count: number): string {
    if (count === 1) {
      return "I've created a complete outfit for you!";
    } else if (count === 2) {
      return "I've created 2 outfit options for you to choose from!";
    } else {
      return `I've created ${count} outfit combinations just for you!`;
    }
  }

  /**
   * Format single outfit for Python frontend compatibility
   * ENHANCED: Now includes score from deterministic scoring matrix
   */
  private formatOutfit(outfit: any, index: number, slotProducts: Map<string, Product[]>): any {
    // Map items to Python frontend format using DESCRIPTION-BASED matching
    const formattedItems = (outfit.items || []).map((item: any) => {
      const slotName = item.slot || item.category;
      const products = slotProducts.get(slotName) || [];

      // Get the description from LLM
      const description = item.description || '';

      if (!description) {
        this.logger.warn(`No description provided for slot "${slotName}"`);
        // Fallback to first product in slot
        const fallbackProduct = products[0];
        if (fallbackProduct) {
          return this.formatProductItem(fallbackProduct, slotName, item.selectionReason);
        }
        return this.formatMissingItem(slotName, item);
      }

      // Find best matching product based on description
      const product = this.findProductByDescription(description, products, slotName);

      if (product) {
        this.logger.debug(`Matched "${description.substring(0, 40)}..." to "${product.title?.substring(0, 40)}..." in slot "${slotName}"`);
        return this.formatProductItem(product, slotName, item.selectionReason);
      }

      // Fallback: Use first available product from slot
      this.logger.warn(`No match found for description "${description.substring(0, 50)}..." in slot "${slotName}", using fallback`);
      const fallbackProduct = products[0];
      if (fallbackProduct) {
        return this.formatProductItem(fallbackProduct, slotName, item.selectionReason || 'Selected as best available match');
      }

      // Final fallback if no products at all
      return this.formatMissingItem(slotName, item);
    });

    // Calculate total price
    const totalPrice = formattedItems.reduce((sum: number, item: any) => {
      return sum + (item.priceValue || 0);
    }, 0);

    return {
      // Python frontend expected fields
      id: `outfit_${index + 1}`,
      outfit_id: index + 1,
      name: outfit.name || `Outfit ${index + 1}`,
      summary: outfit.styleNotes || outfit.occasionFit || 'Stylish outfit for your occasion',
      items: formattedItems,
      total_price: `$${totalPrice.toFixed(2)}`,
      totalPrice: totalPrice,

      // ENHANCED: Score from deterministic scoring matrix (0-10 scale)
      score: outfit.score || 0,
      scoreComponents: outfit.scoreComponents,

      // Reasoning object (matches Python pipeline)
      reasoning: {
        occasion: outfit.occasionFit || 'Appropriate for the occasion',
        weather: outfit.weatherFit || 'Temperature-appropriate fabrics',
        color: outfit.colorHarmony || 'Complementary colors',
        fit: outfit.fitNotes || 'Flattering silhouette',
        trend: outfit.trendAlignment || 'Current fashion trends',
      },

      // Additional fields for enhanced frontend
      style: outfit.style,
      colorScheme: outfit.colorScheme,
      styleNotes: outfit.styleNotes,
      wardrobeSynergy: outfit.wardrobeSynergy,
      occasionFit: outfit.occasionFit,
      tags: outfit.tags || [],
    };
  }

  /**
   * Find best matching product based on description
   * Uses keyword scoring to match description to product titles
   */
  private findProductByDescription(
    description: string,
    products: Product[],
    slotName: string,
  ): Product | undefined {
    if (!products || products.length === 0) {
      return undefined;
    }

    // Score each product and find best match
    const scoredProducts = products.map(product => ({
      product,
      score: this.scoreProductMatch(description, product),
    }));

    // Sort by score descending
    scoredProducts.sort((a, b) => b.score - a.score);

    // Return best match if score is above threshold
    const bestMatch = scoredProducts[0];
    if (bestMatch.score > 10) {  // Minimum threshold
      return bestMatch.product;
    }

    // If no good match, return first product as fallback
    return products[0];
  }

  /**
   * Score how well a product matches a description
   * Higher score = better match
   */
  private scoreProductMatch(description: string, product: Product): number {
    let score = 0;
    const descLower = description.toLowerCase();
    const titleLower = (product.title || '').toLowerCase();

    // Color matching (30 points)
    const colors = [
      'black', 'white', 'blue', 'red', 'green', 'yellow', 'pink', 'purple',
      'orange', 'brown', 'gray', 'grey', 'navy', 'beige', 'tan', 'cream',
      'burgundy', 'maroon', 'olive', 'khaki', 'teal', 'turquoise', 'lavender',
    ];
    for (const color of colors) {
      if (descLower.includes(color) && titleLower.includes(color)) {
        score += 30;
        break;
      }
    }

    // Style keywords (5 points each, max 25)
    const styleWords = [
      'casual', 'formal', 'fitted', 'loose', 'slim', 'relaxed', 'oversized',
      'cropped', 'long', 'short', 'midi', 'maxi', 'mini', 'high-waisted',
      'low-rise', 'crew neck', 'v-neck', 'round neck', 'button-down',
    ];
    let styleMatches = 0;
    for (const word of styleWords) {
      if (descLower.includes(word) && titleLower.includes(word)) {
        score += 5;
        styleMatches++;
        if (styleMatches >= 5) break;
      }
    }

    // Material matching (20 points)
    const materials = [
      'cotton', 'silk', 'denim', 'leather', 'wool', 'linen', 'polyester',
      'cashmere', 'velvet', 'satin', 'chiffon', 'jersey', 'knit', 'fleece',
    ];
    for (const material of materials) {
      if (descLower.includes(material) && titleLower.includes(material)) {
        score += 20;
        break;
      }
    }

    // Item type keywords (15 points)
    const itemTypes = [
      't-shirt', 'tee', 'blouse', 'shirt', 'top', 'jeans', 'pants', 'trousers',
      'skirt', 'dress', 'jacket', 'blazer', 'coat', 'cardigan', 'sweater',
      'shoes', 'boots', 'sneakers', 'heels', 'sandals', 'bag', 'purse',
    ];
    for (const type of itemTypes) {
      if (descLower.includes(type) && titleLower.includes(type)) {
        score += 15;
        break;
      }
    }

    // Brand match (10 points)
    if (product.brand && descLower.includes(product.brand.toLowerCase())) {
      score += 10;
    }

    return score;
  }

  /**
   * Format a product into the expected output structure
   */
  private formatProductItem(product: Product, slotName: string, selectionReason?: string): any {
    return {
      slot: slotName,
      category: slotName,
      name: product.title,
      price: product.price ? `$${product.price.toFixed(2)}` : 'Price unavailable',
      priceValue: product.price || 0,
      url: product.productUrl,
      productUrl: product.productUrl,
      image_url: product.imageUrl,
      imageUrl: product.imageUrl,
      retailer: product.retailer,
      product_id: product.id,
      brand: product.brand,
      selectionReason: selectionReason || 'Selected as best match',
    };
  }

  /**
   * Format a missing/unavailable item
   */
  private formatMissingItem(slotName: string, item: any): any {
    return {
      slot: slotName,
      category: slotName,
      name: item.description || 'Item unavailable',
      price: 'Price unavailable',
      priceValue: 0,
      url: '',
      productUrl: '',
      image_url: '',
      imageUrl: '',
      retailer: 'Unknown',
      product_id: '',
      selectionReason: item.selectionReason || '',
    };
  }

  /**
   * Search for a product across ALL slots when LLM provides a product name
   * This corrects slot assignment when LLM misbehaves
   */
  private findProductAcrossAllSlots(
    productName: string,
    slotProducts: Map<string, Product[]>,
  ): { product: Product; correctSlot: string } | undefined {
    const nameLower = productName.toLowerCase();

    // Search through all slots
    for (const [slot, products] of slotProducts.entries()) {
      for (const product of products) {
        const titleLower = (product.title || '').toLowerCase();

        // Check for strong match (at least 50% of title matches)
        if (titleLower.includes(nameLower) || nameLower.includes(titleLower)) {
          this.logger.log(`Found product "${product.title}" in slot "${slot}" (searched across all slots)`);
          return { product, correctSlot: slot };
        }

        // Also check by ID in case the "name" is actually a partial ID
        if (product.id && (product.id === productName || productName.includes(product.id))) {
          this.logger.log(`Found product by ID "${product.id}" in slot "${slot}"`);
          return { product, correctSlot: slot };
        }
      }
    }

    this.logger.warn(`Could not find product "${productName.substring(0, 50)}..." in any slot`);
    return undefined;
  }

  /**
   * Find product match using multiple strategies
   * Handles cases where Gemini's productId doesn't exactly match our IDs
   */
  private findProductMatch(item: any, products: Product[], slotName: string): Product | undefined {
    // If no products available for this slot, we can't match anything
    if (!products || products.length === 0) {
      return undefined;
    }

    const productId = item.productId;

    // Strategy 0: If productId is missing/undefined, try to match by item name if available
    if (!productId && item.name) {
      const nameMatch = products.find(p =>
        p.title && p.title.toLowerCase().includes(item.name.toLowerCase())
      );
      if (nameMatch) {
        this.logger.debug(`Name match found for "${item.name}" in slot "${slotName}" (missing ID)`);
        return nameMatch;
      }
    }

    // If we still don't have a productId to match against, return undefined (will trigger fallback)
    if (!productId) {
      return undefined;
    }

    // Strategy 1: Exact ID match
    let match = products.find(p => p.id === productId || p.sourceId === productId);
    if (match) {
      this.logger.debug(`Exact match found for "${productId}" in slot "${slotName}"`);
      return match;
    }

    // Strategy 2: Partial ID match (Gemini might truncate IDs)
    match = products.find(p =>
      (p.id && productId.includes(p.id)) ||
      (p.id && p.id.includes(productId)) ||
      (p.sourceId && p.sourceId.includes(productId))
    );
    if (match) {
      this.logger.debug(`Partial match found for "${productId}" in slot "${slotName}"`);
      return match;
    }

    // Strategy 3: Match by index if productId looks like a number (1, 2, 3...)
    const indexMatch = productId.toString().match(/^(\d+)$/);
    if (indexMatch) {
      const idx = parseInt(indexMatch[1], 10) - 1; // Gemini uses 1-based indexing
      if (idx >= 0 && idx < products.length) {
        this.logger.debug(`Index match (${idx + 1}) found in slot "${slotName}"`);
        return products[idx];
      }
    }

    // REMOVED Strategy 4: Name matching within slot
    // This caused slot mixing when LLM used product names as IDs
    // Now handled by findProductAcrossAllSlots in formatOutfit

    this.logger.debug(`No match found for productId "${productId}" in slot "${slotName}"`);
    return undefined;
  }

  /**
   * Response when insufficient products found
   */
  private buildInsufficientProductsResponse(): AgentResponse {
    return {
      message: "I couldn't find enough products to create complete outfits. Let me show you what I found instead!",
      type: ResponseType.TEXT,
      suggestedActions: [
        {
          label: 'Browse individual items',
          action: 'browse_products',
        },
        {
          label: 'Try different search',
          action: 'new_search',
        },
      ],
    };
  }

  /**
   * Response when no outfits generated
   */
  private buildNoOutfitsResponse(): AgentResponse {
    return {
      message: "I found products but couldn't create outfit combinations. Would you like to see the individual items instead?",
      type: ResponseType.TEXT,
      suggestedActions: [
        {
          label: 'Show products',
          action: 'show_products',
        },
        {
          label: 'Adjust preferences',
          action: 'adjust_preferences',
        },
      ],
    };
  }

  /**
   * Replace item in existing outfit
   */
  async replaceOutfitItem(
    outfitId: string,
    slotToReplace: string,
    userContext?: any,
  ): Promise<Product[]> {
    this.logger.debug(
      `Replacing ${slotToReplace} in outfit ${outfitId}`,
    );

    // This would:
    // 1. Get current outfit
    // 2. Search for alternatives in specified slot
    // 3. Return alternative products

    // Placeholder for now
    return [];
  }

  /**
   * Validate that products actually match the slot they were searched for
   * Filters out mismatched products based on title keyword matching
   */
  private validateSlotProducts(slot: string, products: Product[]): Product[] {
    const slotKeywords: Record<string, { include: string[]; exclude: string[] }> = {
      top: {
        include: ['top', 'blouse', 'shirt', 'tee', 't-shirt', 'tank', 'cami', 'sweater', 'cardigan', 'tunic', 'pullover'],
        exclude: ['dress', 'pant', 'jean', 'trouser', 'skirt', 'short', 'shoe', 'boot', 'sneaker', 'bag', 'handbag', 'purse'],
      },
      bottom: {
        include: ['pant', 'jean', 'skirt', 'short', 'trouser', 'legging', 'jogger', 'slack'],
        exclude: ['top', 'blouse', 'shirt', 'tee', 'tank', 'shoe', 'boot', 'sneaker', 'bag', 'purse'],
      },
      dress: {
        include: ['dress', 'gown', 'maxi', 'midi', 'frock'],
        exclude: ['shoe', 'boot', 'bag'],
      },
      shoes: {
        include: ['shoe', 'boot', 'sneaker', 'heel', 'sandal', 'loafer', 'flat', 'pump', 'slipper', 'wedge', 'mule'],
        exclude: ['top', 'blouse', 'shirt', 'pant', 'jean', 'skirt', 'bag', 'purse'],
      },
      outerwear: {
        include: ['jacket', 'coat', 'blazer', 'cardigan', 'sweater', 'hoodie', 'vest', 'parka', 'trench', 'tunic', 'pullover', 'wrap'],
        exclude: ['pant', 'jean', 'skirt', 'shoe', 'boot'],  // More lenient - allow tops that can be layered
      },
      accessories: {
        include: ['bag', 'purse', 'handbag', 'clutch', 'tote', 'backpack', 'satchel', 'crossbody', 'wallet', 'pouch', 'belt', 'scarf'],
        exclude: ['top', 'blouse', 'shirt', 'pant', 'jean', 'skirt', 'shoe', 'boot', 'jacket'],
      },
      jewelry: {
        include: ['jewelry', 'necklace', 'earring', 'bracelet', 'ring', 'pendant', 'chain', 'accessory'],
        exclude: ['bag', 'shoe', 'jacket'],
      },
      clutch: {
        include: ['clutch', 'purse', 'handbag', 'evening bag', 'wristlet', 'pouch'],
        exclude: ['shoe', 'jacket'],
      },
    };

    const slotConfig = slotKeywords[slot];
    if (!slotConfig) {
      // No validation rules for this slot, return all products
      this.logger.debug(`[VALIDATION] No validation rules for slot "${slot}", accepting all products`);
      return products;
    }

    const validatedProducts = products.filter(product => {
      const titleLower = (product.title || '').toLowerCase();
      const productCategory = (product.category || '').toLowerCase();

      // CRITICAL: First check if product's category field matches the slot
      // This is the most reliable indicator since we set it during search
      if (productCategory && productCategory === slot.toLowerCase()) {
        // Category matches, but still check for excluded keywords in title
        const hasExcludedKeyword = slotConfig.exclude.some(keyword =>
          titleLower.includes(keyword.toLowerCase())
        );
        if (!hasExcludedKeyword) {
          return true; // Category matches and no excluded keywords
        }
      }

      // If category doesn't match or product has excluded keywords, validate by title
      // Check if title contains any excluded keywords
      const hasExcludedKeyword = slotConfig.exclude.some(keyword =>
        titleLower.includes(keyword.toLowerCase())
      );

      if (hasExcludedKeyword) {
        this.logger.debug(`[VALIDATION] Rejected "${product.title?.substring(0, 50)}" from slot "${slot}" (contains excluded keyword)`);
        return false;
      }

      // Check if title contains any included keywords
      const hasIncludedKeyword = slotConfig.include.some(keyword =>
        titleLower.includes(keyword.toLowerCase())
      );

      if (!hasIncludedKeyword) {
        this.logger.debug(`[VALIDATION] Rejected "${product.title?.substring(0, 50)}" from slot "${slot}" (missing required keyword)`);
        return false;
      }

      return true;
    });

    this.logger.log(`[VALIDATION] Slot "${slot}": ${validatedProducts.length}/${products.length} products passed validation`);
    return validatedProducts;
  }

  /**
   * Shuffle products in each slot to ensure diversity
   * Uses Fisher-Yates shuffle algorithm
   */
  private shuffleSlotProducts(slotProducts: Map<string, Product[]>): void {
    slotProducts.forEach((products) => {
      for (let i = products.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [products[i], products[j]] = [products[j], products[i]];
      }
    });
  }
}
