import os
from predictefy import Predictefy


def main() -> None:
    api_key = os.environ.get("PREDICTEFY_API_KEY")
    if not api_key:
        raise SystemExit("Set PREDICTEFY_API_KEY before running this example.")

    client = Predictefy(api_key=api_key)
    markets = client.router.fetch_markets({"query": "fed", "status": "active", "limit": 5})

    print(f"Returned {len(markets)} active markets across all 16 served venues:")
    for m in markets:
        prices = ", ".join(f"{o['label']}={o.get('price')}" for o in m.get("outcomes", []))
        print(f"- [{m.get('sourceExchange', 'unknown')}] {m['title']} ({prices})")


if __name__ == "__main__":
    main()
