#!/usr/bin/env python3
"""
Windsor.ai (TikTok Ads) -> Webhook -> WhatsApp

Бүгінгі және кешегі шығынды (аккаунт және кампания бойынша), кампания
бюджеттерін алып, webhook-қа JSON + WhatsApp-қа дайын қысқа мәтін жібереді.

Баптаулар (environment variables):
  WINDSOR_API_KEY  – Windsor.ai API кілті (onboard.windsor.ai -> API сілтемесіндегі api_key)
  WEBHOOK_URL      – деректер жіберілетін URL
  TT_ACCOUNT_IDS   – қай аккаунттар (үтірмен), әдепкі: 7635933636151443464
                     барлығы керек болса: all
  BUDGET_ALERT     – бюджет қалдығы осыдан төмен болса ескерту (USD), әдепкі 100
  TZ_OFFSET_HOURS  – әдепкі 5 (Алматы)
  SINCE            – осы уақыттан бергі шығын. "22:00" (ең соңғы өткен 22:00,
                     мысалы түнгі 2-де іске қоссаңыз – кешегі 22:00)
                     немесе "2026-12-16 22:00". Әдепкі: "22:00"
  HOUR_FIELD       – Windsor-дағы сағат өрісінің аты, әдепкі "hour"

Іске қосу:
  export WINDSOR_API_KEY=... WEBHOOK_URL=https://...
  python3 windsor_to_webhook.py
Cron (30 минут сайын):
  */30 * * * * /usr/bin/python3 /path/windsor_to_webhook.py >> /var/log/windsor.log 2>&1

Ескерту: Windsor аккаунттың ақша балансын / биллингін бермейді (ондай өріс жоқ).
Баланс үшін TikTok Business API керек (tiktok_spend_webhook.py).
"""

import json
import os
import sys
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone

API_KEY = os.environ.get("WINDSOR_API_KEY", "")
WEBHOOK_URL = os.environ.get("WEBHOOK_URL", "")
ACCOUNTS = os.environ.get("TT_ACCOUNT_IDS", "7635933636151443464")
BUDGET_ALERT = float(os.environ.get("BUDGET_ALERT", "100"))
SINCE = os.environ.get("SINCE", "22:00")
HOUR_FIELD = os.environ.get("HOUR_FIELD", "hour")
TZ = timezone(timedelta(hours=float(os.environ.get("TZ_OFFSET_HOURS", "5"))))

FIELDS = [
    "date", "account_name", "account_id", "campaign", "campaign_id",
    "spend", "impressions", "clicks", "conversions",
    "campaign_budget", "campaign_budget_mode",
]


def windsor(date_from, date_to, fields=None):
    q = {
        "api_key": API_KEY,
        "date_from": date_from,
        "date_to": date_to,
        "fields": ",".join(fields or FIELDS),
    }
    url = "https://connectors.windsor.ai/tiktok?" + urllib.parse.urlencode(q)
    with urllib.request.urlopen(url, timeout=120) as r:
        body = json.loads(r.read().decode())
    if body.get("error"):
        raise RuntimeError(body["error"])
    rows = body.get("data", []) or []
    if ACCOUNTS.strip().lower() != "all":
        wanted = {a.strip() for a in ACCOUNTS.split(",") if a.strip()}
        rows = [r for r in rows if str(r.get("account_id")) in wanted]
    return rows


def num(v):
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def parse_since(now):
    """'22:00' -> ең соңғы өткен 22:00; 'YYYY-MM-DD HH:MM' -> дәл сол уақыт."""
    v = SINCE.strip()
    if len(v) <= 5:
        h, m = (int(x) for x in v.split(":"))
        t = now.replace(hour=h, minute=m, second=0, microsecond=0)
        return t if t <= now else t - timedelta(days=1)
    return datetime.strptime(v, "%Y-%m-%d %H:%M").replace(tzinfo=TZ)


def parse_hour(v):
    """Windsor сағат мәні: 22 / "22" / "22:00" / "2026-12-16 22:00:00" -> 22."""
    s = str(v).strip()
    if " " in s:
        s = s.split(" ")[-1]
    return int(s.split(":")[0])


def spend_since(since):
    """since уақытынан бергі шығын (сағат бойынша) және сағаттық бөлінісі."""
    rows = windsor(since.strftime("%Y-%m-%d"), datetime.now(TZ).strftime("%Y-%m-%d"),
                   ["date", "account_id", "account_name", "campaign", HOUR_FIELD, "spend"])
    total, by_hour, by_camp = 0.0, defaultdict(float), defaultdict(float)
    for r in rows:
        try:
            h = parse_hour(r.get(HOUR_FIELD))
        except (TypeError, ValueError):
            continue
        slot = datetime.strptime(r["date"], "%Y-%m-%d").replace(hour=h, tzinfo=TZ)
        if slot < since.replace(minute=0):
            continue
        s = num(r.get("spend"))
        total += s
        by_hour[slot.strftime("%d.%m %H:00")] += s
        by_camp[r.get("campaign")] += s
    return {
        "since": since.isoformat(),
        "spend": round(total, 2),
        "by_hour": {k: round(v, 2) for k, v in sorted(by_hour.items(),
                    key=lambda kv: datetime.strptime(kv[0], "%d.%m %H:00"))},
        "by_campaign": {k: round(v, 2) for k, v in sorted(by_camp.items(), key=lambda kv: -kv[1])},
    }


def main():
    if not API_KEY or not WEBHOOK_URL:
        sys.exit("WINDSOR_API_KEY және WEBHOOK_URL міндетті.")

    now = datetime.now(TZ)
    today = now.strftime("%Y-%m-%d")
    yesterday = (now - timedelta(days=1)).strftime("%Y-%m-%d")

    rows = windsor(yesterday, today)

    spend = defaultdict(float)                       # (account, date) -> spend
    camp = defaultdict(lambda: {"today": 0.0, "yesterday": 0.0})
    budgets = {}
    names = {}
    for r in rows:
        acc = str(r.get("account_id"))
        names[acc] = r.get("account_name") or acc
        s = num(r.get("spend"))
        spend[(acc, r.get("date"))] += s
        key = (acc, r.get("campaign"))
        camp[key]["today" if r.get("date") == today else "yesterday"] += s
        if r.get("campaign_budget") not in (None, "", 0):
            budgets[key] = num(r.get("campaign_budget"))

    accounts = []
    lines = [f"📊 TikTok Ads — {now:%d.%m %H:%M}"]
    alerts = []
    for acc in sorted(names):
        t, y = spend[(acc, today)], spend[(acc, yesterday)]
        campaigns = []
        for (a, c), v in camp.items():
            if a != acc:
                continue
            b = budgets.get((a, c))
            left = round(b - v["today"], 2) if b else None
            campaigns.append({
                "campaign": c,
                "spend_today": round(v["today"], 2),
                "spend_yesterday": round(v["yesterday"], 2),
                "daily_budget": b,
                "budget_left_today": left,
            })
            if left is not None and left < BUDGET_ALERT and v["today"] > 0:
                alerts.append(f"⚠️ {names[acc]} / {c}: бюджет қалдығы {left} USD")
        campaigns.sort(key=lambda x: x["spend_today"], reverse=True)
        accounts.append({
            "account_id": acc,
            "account_name": names[acc],
            "spend_today": round(t, 2),
            "spend_yesterday": round(y, 2),
            "campaigns": campaigns,
        })
        lines.append(f"\n🔹 {names[acc]}\n💰 Бүгін: {t:.2f} USD\n📅 Кеше: {y:.2f} USD")
        top = [c for c in campaigns if c["spend_today"] > 0][:3]
        for c in top:
            bl = f" (қалдық {c['budget_left_today']})" if c["budget_left_today"] is not None else ""
            lines.append(f"  • {c['campaign']}: {c['spend_today']:.2f}{bl}")

    if not accounts:
        lines.append("\nДерек жоқ (аккаунт ID немесе кілтті тексеріңіз).")

    since = parse_since(now)
    try:
        since_data = spend_since(since)
        lines.append(f"\n⏱ {since:%d.%m %H:%M}-ден бері: {since_data['spend']:.2f} USD")
    except Exception as e:
        since_data = {"since": since.isoformat(), "error": str(e)}
    lines += [""] + alerts if alerts else []

    payload = {
        "source": "windsor_tiktok",
        "sent_at": now.isoformat(),
        "today": today,
        "yesterday": yesterday,
        "accounts": accounts,
        "alerts": alerts,
        "spend_since": since_data,
        "summary_text": "\n".join(lines),   # WhatsApp-қа осыны жіберіңіз
    }

    req = urllib.request.Request(
        WEBHOOK_URL,
        data=json.dumps(payload, ensure_ascii=False).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        print(f"{now.isoformat()} webhook -> HTTP {r.status}")


if __name__ == "__main__":
    main()
