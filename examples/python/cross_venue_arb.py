import os
from predictefy import Predictefy


def main() -> None:
    api_key = os.environ.get("PREDICTEFY_API_KEY")
    if not api_key:
        raise SystemExit("Set PREDICTEFY_API_KEY before running this example.")

    client = Predictefy(api_key=api_key)
    discrepancies = client.fetch_discrepancies({"live": True, "limit": 10})
    print(f"Found {len(discrepancies)} live cross-venue discrepancies:")
    for row in discrepancies:
        print(row)


if __name__ == "__main__":
    main()
