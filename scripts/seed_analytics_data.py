
import uuid
import random
from pathlib import Path
from datetime import datetime, timedelta, timezone

# ==========================================
# BLE SMART ACCESS - ANALYTICS TEST DATA
# ==========================================

TARGET_USERS = 50
TARGET_EVENTS = 5000

NAMESPACE = uuid.UUID(
    "eddb44c1-203d-4c55-962f-840b8f9f1931"
)

ADMIN_ID = "00000000-0000-4000-8000-000000000001"

DOORS = [
    (3, "Laboratory", "Floor 2"),
    (4, "Server Room", "Floor 3"),
    (5, "Manager Office", "Floor 2"),
    (6, "Meeting Room", "Floor 1"),
    (7, "Storage", "Basement"),
    (8, "Side Entrance", "Ground Floor"),
]

DOOR_LIMITS = {
    1: 45,
    2: 35,
    3: 25,
    4: 8,
    5: 12,
    6: 30,
    7: 15,
    8: 40,
}


# ==========================================
# IDENTIFIERS
# ==========================================

def make_user_id(number):
    if number <= 2:
        return uuid.UUID(
            f"00000000-0000-4000-8000-{number:012d}"
        )
    return uuid.uuid5(
        NAMESPACE, f"analytics-user-{number}"
    )


def make_door_id(number):
    if number <= 2:
        return uuid.UUID(
            f"00000000-0000-4000-8000-{100 + number:012d}"
        )
    return uuid.uuid5(
        NAMESPACE, f"analytics-door-{number}"
    )


def make_device_id(number):
    if number <= 2:
        return uuid.UUID(
            f"00000000-0000-4000-8000-{200 + number:012d}"
        )
    return uuid.uuid5(
        NAMESPACE, f"analytics-device-{number}"
    )


# ==========================================
# USERS
# ==========================================

def generate_users():
    statements = []

    for number in range(3, TARGET_USERS + 1):
        user_id = make_user_id(number)
        email = f"analytics-user-{number:03d}@example.test"
        name = f"Analytics Test User {number:03d}"
        role = "admin" if number in (3, 4) else "member"

        statements.append(f"""
INSERT INTO users (
    user_id, email, email_normalized,
    display_name, system_role, account_status
)
VALUES (
    '{user_id}', '{email}', '{email}',
    '{name}', '{role}', 'active'
)
ON CONFLICT DO NOTHING;
""")

    return statements


# ==========================================
# DOORS AND DEVICES
# ==========================================

def generate_doors_and_devices():
    statements = []

    for number, name, location in DOORS:
        door_id = make_door_id(number)
        device_id = make_device_id(number)

        statements.append(f"""
INSERT INTO doors (
    door_id, display_name, location_label
)
VALUES (
    '{door_id}', '{name}', '{location}'
)
ON CONFLICT DO NOTHING;
""")

        statements.append(f"""
INSERT INTO door_devices (
    device_id, door_id, device_ref,
    registered_by_user_id, firmware_version
)
VALUES (
    '{device_id}', '{door_id}',
    'analytics-device-{number:03d}',
    '{ADMIN_ID}', 'test-fw-1.0'
)
ON CONFLICT DO NOTHING;
""")

    return statements


# ==========================================
# ACCESS GRANTS
# ==========================================

def build_permissions():
    rng = random.Random(42)
    permissions = set()

    for door_number, user_count in DOOR_LIMITS.items():
        selected = rng.sample(
            range(1, TARGET_USERS + 1),
            user_count
        )

        for user_number in selected:
            permissions.add((user_number, door_number))

    return permissions


def generate_access_grants(permissions):
    statements = []

    for user_number, door_number in sorted(permissions):
        user_id = make_user_id(user_number)
        door_id = make_door_id(door_number)

        grant_id = uuid.uuid5(
            NAMESPACE,
            f"analytics-grant-{user_number}-{door_number}"
        )

        role = (
            "admin" if user_number in (1, 3, 4)
            else "member"
        )

        statements.append(f"""
INSERT INTO access_grants (
    grant_id, user_id, door_id,
    access_role, grant_status,
    valid_from, valid_until,
    schedule_rule, granted_by_user_id
)
VALUES (
    '{grant_id}', '{user_id}', '{door_id}',
    '{role}', 'active',
    '2026-01-01T00:00:00Z',
    '2028-01-01T00:00:00Z',
    '{{}}'::jsonb, '{ADMIN_ID}'
)
ON CONFLICT DO NOTHING;
""")

    return statements


# ==========================================
# ACCESS EVENTS
# ==========================================

def generate_access_events(permissions):
    rng = random.Random(2026)
    statements = []

    start_date = datetime(
        2026, 10, 1, tzinfo=timezone.utc
    )

    # Unique event sequence for each device
    device_sequences = {
        number: 0 for number in range(1, 9)
    }

    # Authorized user-door combinations
    allowed_pairs = sorted(permissions)

    # Unauthorized combinations
    denied_pairs = [
        (user, door)
        for user in range(1, TARGET_USERS + 1)
        for door in range(1, 9)
        if (user, door) not in permissions
    ]

    counts = {
        "granted": 0,
        "denied": 0,
        "off_hours": 0,
    }

    for index in range(TARGET_EVENTS):

        # 80% successful, 20% denied
        is_granted = rng.random() < 0.80

        if is_granted:
            user_number, door_number = rng.choice(
                allowed_pairs
            )
            decision = "granted"
            reason_code = "OK"  # contract ReasonCode (openapi.yaml)
        else:
            user_number, door_number = rng.choice(
                denied_pairs
            )
            decision = "denied"
            reason_code = "NO_PERMISSION"  # user has no grant for this door

        # Simulate normal and late-night activity
        is_off_hours = rng.random() < 0.12

        day_offset = rng.randint(0, 29)

        if is_off_hours:
            hour = rng.choice([0, 1, 2, 3, 4, 5, 22, 23])
            counts["off_hours"] += 1
        else:
            hour = rng.randint(8, 19)

        minute = rng.randint(0, 59)
        second = rng.randint(0, 59)

        occurred_at = (
            start_date
            + timedelta(
                days=day_offset,
                hours=hour,
                minutes=minute,
                seconds=second
            )
        )

        # Simulate server receiving the event shortly later
        received_at = occurred_at + timedelta(
            seconds=rng.randint(1, 15)
        )

        device_sequences[door_number] += 1
        sequence = device_sequences[door_number]

        event_id = uuid.uuid5(
            NAMESPACE,
            f"analytics-event-{index + 1}"
        )

        user_id = make_user_id(user_number)
        door_id = make_door_id(door_number)
        device_id = make_device_id(door_number)

        statements.append(f"""
INSERT INTO access_events (
    event_id,
    door_id,
    device_id,
    device_sequence,
    user_id,
    credential_ref,
    decision,
    reason_code,
    occurred_at_device,
    received_at_server
)
VALUES (
    '{event_id}',
    '{door_id}',
    '{device_id}',
    {sequence},
    '{user_id}',
    NULL,
    '{decision}',
    '{reason_code}',
    '{occurred_at.isoformat()}',
    '{received_at.isoformat()}'
)
ON CONFLICT DO NOTHING;
""")

        counts[decision] += 1

    return statements, counts


# ==========================================
# MAIN
# ==========================================

def main():
    output = (
        Path(__file__).resolve().parent
        / "analytics_test_data.sql"
    )

    permissions = build_permissions()

    events, counts = generate_access_events(
        permissions
    )

    sql_lines = ["BEGIN;"]

    sql_lines.extend(generate_users())
    sql_lines.extend(generate_doors_and_devices())
    sql_lines.extend(
        generate_access_grants(permissions)
    )
    sql_lines.extend(events)

    sql_lines.append("COMMIT;")

    output.write_text(
        "\n".join(sql_lines),
        encoding="utf-8"
    )

    print("===================================")
    print("BLE SMART ACCESS - ANALYTICS DATA")
    print("===================================")
    print("Users target: 50")
    print("Doors target: 8")
    print("Devices target: 8")
    print("Synthetic grants:", len(permissions))
    print("Access events prepared:", len(events))
    print("Granted events:", counts["granted"])
    print("Denied events:", counts["denied"])
    print("Off-hours events:", counts["off_hours"])
    print("SQL file:", output)
    print("Database has NOT been modified.")


if __name__ == "__main__":
    main()
