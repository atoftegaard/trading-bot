import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ApiService, Status, TradeLogEntry, AccountSnapshot } from './api.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit {
  status: Status | null = null;
  trades: TradeLogEntry[] = [];
  account: AccountSnapshot | null = null;
  loading = false;
  errorMessage = '';

  constructor(private api: ApiService) {}

  ngOnInit(): void {
    this.refreshAll();
    // Light polling so the dashboard stays current if the backend's own
    // cron scheduler fires a cycle in the background.
    setInterval(() => this.refreshAll(), 30_000);
  }

  refreshAll(): void {
    this.api.getStatus().subscribe({
      next: (s) => (this.status = s),
      error: (e) => (this.errorMessage = `Could not reach backend at localhost:4000 - is it running? (${e.message})`)
    });
    this.api.getTrades().subscribe({ next: (t) => (this.trades = t) });
    this.api.getPositions().subscribe({ next: (a) => (this.account = a) });
  }

  runCycleNow(): void {
    this.loading = true;
    this.api.runCycle().subscribe({
      next: () => {
        this.loading = false;
        this.refreshAll();
      },
      error: (e) => {
        this.loading = false;
        this.errorMessage = e.message;
      }
    });
  }

  toggleKillSwitch(): void {
    const next = !this.status?.killSwitchEngaged;
    this.api.setKillSwitch(next).subscribe(() => this.refreshAll());
  }
}
