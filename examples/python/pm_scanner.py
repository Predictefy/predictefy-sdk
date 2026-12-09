import os
from predictefy import Predictefy


def main() -> None:
    api_key = os.environ.get("PREDICTEFY_API_KEY")
    if not api_key:
        raise SystemExit("Set PREDICTEFY_API_KEY before running this example.")

    client = Predictefy(api_key=api_key)
    best_odds = client.fetch_pm_scanner_best_odds({"limit": 10})
    rows = best_odds.get("items", [])
    print(f"Best-odds rows: {len(rows)} of {best_odds.get('total', 0)}")
    for row in rows:
        quote = row["quote"]
        print(
            f"#{row['rank']} {row['selectionKey']} -> "
            f"{quote['venue']} @ {quote['price']} (depth: {quote['depth']})"
        )


if __name__ == "__main__":
    main()
