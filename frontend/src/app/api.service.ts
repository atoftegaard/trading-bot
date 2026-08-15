import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

// Mirrors of the backend's src/types.ts shapes (kept minimal and duplicated
// here rather than shared, since frontend/backend are separate npm
// projects in this scaffold - fine for now, worth a shared package later
// if the types drift).
export interface Status {
  mode: 'paper' | 'live';
  saxoEnvironment: 'sim' | 'live';
  aiConfigured: boolean;
  killSwitchEngaged: boolean;
  lastCycle: CycleResult | null;
}

export interface CycleResult {
  ranAt: string;
  symbolsProcessed: number;
  tradesProposed: number;
  tradesPlaced: number;
  notes: string[];
}

export interface TradeLogEntry {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  estimatedPrice: number;
  status: string;
  mode: string;
  reasoning: string;
  riskNotes: string;
  createdAt: string;
}

export interface Position {
  symbol: string;
  quantity: number;
  averageEntryPrice: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  openedAt: string;
}

export interface AccountSnapshot {
  equity: number;
  cash: number;
  realizedPnlToday: number;
  positions: Position[];
  asOf: string;
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  // Change if your backend runs on a different host/port.
  private readonly baseUrl = 'http://localhost:4000';

  constructor(private http: HttpClient) {}

  getStatus(): Observable<Status> {
    return this.http.get<Status>(`${this.baseUrl}/api/status`);
  }

  runCycle(): Observable<CycleResult> {
    return this.http.post<CycleResult>(`${this.baseUrl}/api/run-cycle`, {});
  }

  getTrades(): Observable<TradeLogEntry[]> {
    return this.http.get<TradeLogEntry[]>(`${this.baseUrl}/api/trades`);
  }

  getPositions(): Observable<AccountSnapshot> {
    return this.http.get<AccountSnapshot>(`${this.baseUrl}/api/positions`);
  }

  setKillSwitch(on: boolean): Observable<{ killSwitchEngaged: boolean }> {
    return this.http.post<{ killSwitchEngaged: boolean }>(`${this.baseUrl}/api/kill-switch`, { on });
  }
}
