"""Regenerate api/_lib/catalog.js from the Unity avatar asset files.

Run from the backend folder:
    python scripts/generate-catalog.py

Point ASSETS_DIR at your Unity Assets folder if the project is elsewhere.
"""

import glob
import json
import os
import re

ASSETS_DIR = os.environ.get(
    "ASSETS_DIR",
    os.path.join(os.path.dirname(__file__), "..", "..", "Assets"),
)
OUT_FILE = os.path.join(os.path.dirname(__file__), "..", "api", "_lib", "catalog.js")

ITEM_TYPES = {
    1: "Animal",
    2: "Character",
    3: "Outfit",
    4: "BodyPart_Head",
    5: "BodyPart_Eye",
    6: "BodyPart_Torso",
    7: "BodyPart_ArmLeft",
    8: "BodyPart_ArmRight",
    9: "BodyPart_Butt",
    10: "BodyPart_Tail",
    11: "Clothing_Top",
    12: "Accessory_Head",
    13: "Accessory_Face",
    14: "Accessory_Neck",
    15: "Accessory_Shoulder",
    16: "Accessory_Hand",
}

DEFAULT_GORILLA_PARTS = {
    "bp_head_gorilla",
    "bp_eye_gorilla",
    "bp_torso_gorilla",
    "bp_arm_l_gorilla",
    "bp_arm_r_gorilla",
    "bp_butt_gorilla",
}

DROP_WORDS = {
    "bp", "acc", "head", "eye", "torso", "arm", "l", "r",
    "butt", "tail", "face", "fit",
}


def humanize(item_id):
    words = [w for w in item_id.split("_") if w not in DROP_WORDS]
    if not words:
        words = item_id.split("_")
    return " ".join(w[:1].upper() + w[1:] for w in words)


def price_for(item_id, item_type):
    if item_id in DEFAULT_GORILLA_PARTS:
        return 0
    if item_id.startswith("bp_"):
        return 150
    # Deterministic simple pricing for accessories
    return 100 + (sum(ord(c) for c in item_id) % 4) * 50


def main():
    MonoBehaviour = os.path.join(ASSETS_DIR, "MonoBehaviour")
    items = []
    for path in sorted(
        glob.glob(os.path.join(MonoBehaviour, "bp_*.asset"))
        + glob.glob(os.path.join(MonoBehaviour, "acc_*.asset"))
    ):
        item_id = os.path.splitext(os.path.basename(path))[0]
        text = open(path, encoding="utf-8", errors="ignore").read()
        match = re.search(r"^  itemType: (\d+)", text, re.M)
        item_type_num = int(match.group(1)) if match else 0
        items.append({
            "id": item_id,
            "name": humanize(item_id),
            "type": ITEM_TYPES.get(item_type_num, "None"),
            "showInShop": True,
            "hardPrice": price_for(item_id, item_type_num),
            "subItems": [],
            "subItemsFlat": [],
        })

    # Animal bundles let players buy a whole animal via parent/subItemsFlat resolution.
    for animal in ("cat", "frog", "pug", "gorilla"):
        bundle_id = f"animal_{animal}"
        parts = sorted(item["id"] for item in items if item["id"].endswith(f"_{animal}"))
        if not parts:
            continue
        items.append({
            "id": bundle_id,
            "name": f"{animal.title()} Animal Bundle",
            "type": "Animal",
            "showInShop": True,
            "hardPrice": 0 if animal == "gorilla" else 400,
            "subItems": parts,
            "subItemsFlat": parts + [bundle_id],
        })

    products = [
        {
            "id": "ac_soft_currency_1000",
            "name": "1,000 Coins",
            "description": "Grants 1,000 soft currency",
            "consumable": True,
            "enabled": True,
            "rewardSoft": 1000,
            "rewardHard": 0,
            "rewardAvatarItems": [],
            "rewardAvatarItemsFlat": [],
        },
        {
            "id": "ac_hard_currency_500",
            "name": "500 Gems",
            "description": "Grants 500 hard currency",
            "consumable": True,
            "enabled": True,
            "rewardSoft": 0,
            "rewardHard": 500,
            "rewardAvatarItems": [],
            "rewardAvatarItemsFlat": [],
        },
        {
            "id": "ac_animal_cat",
            "name": "Cat Animal",
            "description": "Unlocks all Cat body parts",
            "consumable": False,
            "enabled": True,
            "rewardSoft": 0,
            "rewardHard": 0,
            "rewardAvatarItems": ["animal_cat"],
            "rewardAvatarItemsFlat": ["animal_cat"],
        },
        {
            "id": "ac_hats_starter",
            "name": "Starter Hats",
            "description": "Unlocks two head accessories",
            "consumable": False,
            "enabled": True,
            "rewardSoft": 0,
            "rewardHard": 0,
            "rewardAvatarItems": ["acc_head_beanie", "acc_head_top_hat"],
            "rewardAvatarItemsFlat": ["acc_head_beanie", "acc_head_top_hat"],
        },
    ]

    doc = (
        "// Generated from Unity avatar assets by scripts/generate-catalog.py.\n"
        "// Edit freely to change prices, add bundles, or match your Meta Quest SKUs.\n"
        "export const DEFAULT_GORILLA_PARTS = "
        + json.dumps(sorted(DEFAULT_GORILLA_PARTS), indent=2)
        + ";\n\n"
        "export const AVATAR_ITEMS = "
        + json.dumps(items, indent=2)
        + ";\n\n"
        "export const PRODUCTS = "
        + json.dumps(products, indent=2)
        + ";\n"
    )
    with open(OUT_FILE, "w", encoding="utf-8", newline="\n") as out:
        out.write(doc)
    print(f"Wrote {len(items)} avatar items and {len(products)} products to {OUT_FILE}")


if __name__ == "__main__":
    main()
