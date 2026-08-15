import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  TRADING_MODE: z.enum(['paper', 'live']).default('paper'),

  SAXO_ENVIRONMENT: z.enum(['sim', 'live']).default('sim'),
  SAXO_CLIENT_ID: z.string().default(''),
  SAXO_CLIENT_SECRET: z.string().default(''),
  SAXO_REDIRECT_URI: z.string().default('http://localhost:4000/auth/saxo/callback'),
  SAXO_REFRESH_TOKEN: z.string().default(''),

  NEWS_API_KEY: z.string().default(''),
  NEWS_PROVIDER: z.enum(['finnhub']).default('finnhub'),

  ANTHROPIC_API_KEY: z.string().default(''),

  PORT: z.coerce.number().default(4000),

  MAX_POSITION_PCT_OF_EQUITY: z.coerce.number().min(0).max(1).default(0.05),
  MAX_DAILY_LOSS_PCT: z.coerce.number().min(0).max(1).default(0.02),
  MAX_OPEN_POSITIONS: z.coerce.number().int().min(1).default(8)
});

export const env = EnvSchema.parse(process.env);

// Hard safety rail: this is intentionally NOT overridable by a single env
// var typo. Going live requires TRADING_MODE=live *and* SAXO_ENVIRONMENT=live
// *and* a non-empty refresh token, checked again at order-placement time in
// broker/saxoClient.ts. Belt and suspenders on purpose - this code places
// real orders with real money if all three line up.
export const isLiveTrading =
  env.TRADING_MODE === 'live' && env.SAXO_ENVIRONMENT === 'live';
