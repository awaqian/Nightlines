#!/usr/bin/env python3
"""
Nightlines 1.3.0 — Encrypted 3-2-1 Backup & Restore Tool (Zero-Card / Always Free).

Architecture:
- Copy 1 (Local): AES-256-GCM encrypted `.tar.gz.enc` + `.sha256` on host (`chmod 0600`).
- Copy 2 (Cloud): OCI Object Storage Always Free private bucket (`NoPublicAccess`).
- Copy 3 (Off-site): Hub Debian copy over SSH/SCP (`--remote-ssh` or relay pull/push).

Security invariants:
- Plaintext tar.gz exists ONLY inside a `0700` ephemeral temp dir and is deleted in `finally`.
- Authenticated encryption: AES-256-GCM + PBKDF2-HMAC-SHA256 (310,000 iterations), header `NLBK1`.
- Passphrase loaded strictly from chmod 600 `--passphrase-file` or `NL_BACKUP_PASSPHRASE` env var.
- Restore NEVER overwrites live `/etc` or `/opt`; refuses unsafe `--dest` paths and checks tar members for traversal.
- Never prints secrets, passphrases, OCIDs, or file contents.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

MAGIC = b"NLBK1"
SALT_LEN = 16
NONCE_LEN = 12
PBKDF2_ITERS = 310_000
DEFAULT_SOURCES = [
    "/opt/nightlines-bridge/chain-uri.txt",
    "/opt/nightlines-oracle-cloady/.env",
    "/opt/nightlines-oracle-railway/.env",
    "/opt/vless-socks/credentials.txt",
    "/etc/sing-box/config.json",
    "/opt/nightlines-watchdog/watchdog.env",
]


def load_passphrase(passphrase_file: str | None) -> bytes:
    if passphrase_file:
        p = Path(passphrase_file).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"Passphrase file not found: {p}")
        mode = stat.S_IMODE(p.stat().st_mode)
        if mode & 0o077:
            raise PermissionError(f"Refusing passphrase file with group/world permissions ({oct(mode)}): {p}")
        raw = p.read_text(encoding="utf-8").strip()
        if len(raw) < 16:
            raise ValueError("Passphrase file content too short (minimum 16 characters).")
        return raw.encode("utf-8")
    env_val = os.environ.get("NL_BACKUP_PASSPHRASE", "").strip()
    if len(env_val) < 16:
        raise ValueError("Provide --passphrase-file (chmod 600) or NL_BACKUP_PASSPHRASE (>= 16 chars).")
    return env_val.encode("utf-8")


def derive_key(passphrase: bytes, salt: bytes) -> bytes:
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=PBKDF2_ITERS)
    return kdf.derive(passphrase)


def encrypt_bytes(plaintext: bytes, passphrase: bytes) -> bytes:
    salt = os.urandom(SALT_LEN)
    nonce = os.urandom(NONCE_LEN)
    key = derive_key(passphrase, salt)
    ct = AESGCM(key).encrypt(nonce, plaintext, MAGIC)
    return MAGIC + salt + nonce + ct


def decrypt_bytes(blob: bytes, passphrase: bytes) -> bytes:
    header_len = len(MAGIC) + SALT_LEN + NONCE_LEN
    if len(blob) <= header_len or blob[: len(MAGIC)] != MAGIC:
        raise ValueError("Invalid backup header or corrupted ciphertext.")
    salt = blob[len(MAGIC) : len(MAGIC) + SALT_LEN]
    nonce = blob[len(MAGIC) + SALT_LEN : header_len]
    ct = blob[header_len:]
    key = derive_key(passphrase, salt)
    return AESGCM(key).decrypt(nonce, ct, MAGIC)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def normalize_oci_home(oci_config_path: str) -> str:
    resolved = Path(oci_config_path).expanduser().resolve()
    if resolved.parent.name == ".oci":
        os.environ["HOME"] = str(resolved.parent.parent)
    return str(resolved)


def get_oci_client(oci_config_path: str):
    import oci  # type: ignore

    cfg_path = normalize_oci_home(oci_config_path)
    cfg = oci.config.from_file(cfg_path)
    client = oci.object_storage.ObjectStorageClient(cfg)
    namespace = client.get_namespace().data
    compartment = os.environ.get("OCI_COMPARTMENT_ID", "").strip() or cfg["tenancy"]
    return oci, client, namespace, compartment


def ensure_private_bucket(oci, client, namespace: str, compartment: str, bucket_name: str) -> str:
    try:
        b = client.get_bucket(namespace, bucket_name).data
        return getattr(b, "public_access_type", "Unknown")
    except oci.exceptions.ServiceError as exc:
        if exc.status != 404:
            raise
    details = oci.object_storage.models.CreateBucketDetails(
        name=bucket_name,
        compartment_id=compartment,
        public_access_type="NoPublicAccess",
        storage_tier="Standard",
    )
    created = client.create_bucket(namespace, details).data
    return getattr(created, "public_access_type", "NoPublicAccess")


def prune_local_archives(local_dir: Path, keep_local: int) -> int:
    if keep_local < 1:
        return 0
    archives = sorted(local_dir.glob("nightlines-backup-*.tar.gz.enc"), key=lambda p: p.stat().st_mtime, reverse=True)
    removed = 0
    for old in archives[keep_local:]:
        old.unlink(missing_ok=True)
        Path(str(old) + ".sha256").unlink(missing_ok=True)
        removed += 1
    return removed


def cmd_backup(args: argparse.Namespace) -> int:
    passphrase = load_passphrase(args.passphrase_file)
    sources = args.sources or DEFAULT_SOURCES
    existing: list[Path] = []
    skipped: list[str] = []
    for raw in sources:
        p = Path(raw)
        if p.is_file() or p.is_dir():
            existing.append(p)
        else:
            skipped.append(raw)
    if not existing:
        raise FileNotFoundError("No source files/directories exist to back up.")

    local_dir = Path(args.local_dir).expanduser().resolve()
    local_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(local_dir, 0o700)

    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
    base_name = f"nightlines-backup-{stamp}.tar.gz.enc"
    enc_path = local_dir / base_name
    sha_path = local_dir / f"{base_name}.sha256"

    included_manifest: list[dict[str, object]] = []
    with tempfile.TemporaryDirectory(prefix="nl-bk-") as tmpdir:
        os.chmod(tmpdir, 0o700)
        tar_path = Path(tmpdir) / "payload.tar.gz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for src in existing:
                arcname = str(src).lstrip("/")
                tf.add(src, arcname=arcname, recursive=True)
                if src.is_file():
                    included_manifest.append({"path": arcname, "bytes": src.stat().st_size})
                else:
                    included_manifest.append({"path": arcname, "dir": True})
        plain_tar_bytes = tar_path.read_bytes()
        enc_bytes = encrypt_bytes(plain_tar_bytes, passphrase)

    enc_path.write_bytes(enc_bytes)
    os.chmod(enc_path, 0o600)
    digest = sha256_file(enc_path)
    sha_path.write_text(f"{digest}  {base_name}\n", encoding="utf-8")
    os.chmod(sha_path, 0o600)
    pruned = prune_local_archives(local_dir, args.keep_local)

    oci_result: dict[str, object] = {"uploaded": False}
    if not args.skip_oci:
        oci, client, ns, comp = get_oci_client(args.oci_config)
        access_type = ensure_private_bucket(oci, client, ns, comp, args.bucket)
        obj_name = f"{args.oci_prefix.strip('/')}/{base_name}" if args.oci_prefix.strip("/") else base_name
        sha_obj_name = f"{obj_name}.sha256"
        with enc_path.open("rb") as fh:
            put_enc = client.put_object(ns, args.bucket, obj_name, fh)
        with sha_path.open("rb") as fh:
            client.put_object(ns, args.bucket, sha_obj_name, fh)
        head = client.head_object(ns, args.bucket, obj_name)
        oci_result = {
            "uploaded": True,
            "bucket": args.bucket,
            "public_access_type": access_type,
            "object_name": obj_name,
            "sha_object_name": sha_obj_name,
            "remote_bytes": int(head.headers.get("content-length", 0)),
            "etag": str(put_enc.headers.get("etag", "")),
        }

    offsite_result: dict[str, object] = {"uploaded": False}
    if args.remote_ssh and args.remote_dir:
        q_remote_dir = shlex.quote(args.remote_dir)
        remote_target = f"{args.remote_ssh}:{args.remote_dir.rstrip('/')}/"
        subprocess.run(["ssh", "-o", "BatchMode=yes", args.remote_ssh, f"mkdir -p {q_remote_dir} && chmod 700 {q_remote_dir}"], check=True)
        subprocess.run(["scp", "-q", str(enc_path), str(sha_path), remote_target], check=True)
        offsite_result = {"uploaded": True, "remote_dir": args.remote_dir}

    print(
        json.dumps(
            {
                "ok": True,
                "archive": base_name,
                "local_path": str(enc_path),
                "encrypted_bytes": enc_path.stat().st_size,
                "plaintext_tar_bytes": len(plain_tar_bytes),
                "sha256": digest,
                "pruned_old_local": pruned,
                "included": included_manifest,
                "skipped_missing": skipped,
                "oci": oci_result,
                "offsite": offsite_result,
            },
            indent=2,
        )
    )
    return 0


def safe_extract_tar(tar_path: Path, dest_dir: Path) -> list[dict[str, object]]:
    restored: list[dict[str, object]] = []
    dest_resolved = dest_dir.resolve()
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk():
                raise ValueError(f"Refusing symlink/hardlink in backup archive: {member.name}")
            rel = Path(member.name)
            if rel.is_absolute() or ".." in rel.parts:
                raise ValueError(f"Unsafe tar member path: {member.name}")
            target = (dest_resolved / rel).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise ValueError(f"Path traversal detected: {member.name}")
        tf.extractall(dest_resolved, filter="data")
        for member in tf.getmembers():
            extracted = (dest_resolved / member.name).resolve()
            if member.isdir() and extracted.is_dir():
                os.chmod(extracted, 0o700)
            elif member.isfile() and extracted.is_file():
                os.chmod(extracted, 0o600)
                restored.append({"path": member.name, "bytes": member.size})
    return restored


FORBIDDEN_RESTORE_TREES = (
    Path("/etc"),
    Path("/opt"),
    Path("/usr"),
    Path("/boot"),
    Path("/bin"),
    Path("/sbin"),
    Path("/lib"),
    Path("/lib64"),
    Path("/root"),
    Path("/var/backups"),
)


def validate_safe_restore_dest(dest_dir: Path) -> None:
    if str(dest_dir) in {"/", "/var", "/home"}:
        raise ValueError(f"Refusing unsafe live system restore destination: {dest_dir}")
    for tree in FORBIDDEN_RESTORE_TREES:
        if dest_dir == tree or tree in dest_dir.parents:
            raise ValueError(f"Refusing unsafe live system restore destination inside {tree}: {dest_dir}")


def cmd_restore(args: argparse.Namespace) -> int:
    passphrase = load_passphrase(args.passphrase_file)
    dest_dir = Path(args.dest).expanduser().resolve()
    validate_safe_restore_dest(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    allowed_uids = {os.geteuid()}
    sudo_uid = os.environ.get("SUDO_UID", "").strip()
    if os.geteuid() == 0 and sudo_uid.isdigit():
        allowed_uids.add(int(sudo_uid))
    if dest_dir.stat().st_uid not in allowed_uids:
        raise PermissionError(f"Refusing restore destination not owned by current uid: {dest_dir}")
    os.chmod(dest_dir, 0o700)

    with tempfile.TemporaryDirectory(prefix="nl-rs-") as tmpdir:
        os.chmod(tmpdir, 0o700)
        tmp_path = Path(tmpdir)
        if args.from_oci:
            _, client, ns, _ = get_oci_client(args.oci_config)
            enc_file = tmp_path / Path(args.from_oci).name
            sha_file = tmp_path / (Path(args.from_oci).name + ".sha256")
            obj = client.get_object(ns, args.bucket, args.from_oci)
            with enc_file.open("wb") as fh:
                for chunk in obj.data.raw.stream(65536, decode_content=False):
                    fh.write(chunk)
            try:
                sobj = client.get_object(ns, args.bucket, args.from_oci + ".sha256")
                sha_file.write_bytes(sobj.data.content)
            except Exception:
                pass
            source_label = f"oci://{args.bucket}/{args.from_oci}"
        elif args.input:
            src_enc = Path(args.input).expanduser().resolve()
            if not src_enc.is_file():
                raise FileNotFoundError(f"Backup archive not found: {src_enc}")
            enc_file = tmp_path / src_enc.name
            shutil.copy2(src_enc, enc_file)
            src_sha = Path(str(src_enc) + ".sha256")
            sha_file = tmp_path / (src_enc.name + ".sha256")
            if src_sha.is_file():
                shutil.copy2(src_sha, sha_file)
            source_label = str(src_enc)
        else:
            raise ValueError("Specify either --from-oci or --input for restore.")

        actual_sha = sha256_file(enc_file)
        sha_verified = False
        if sha_file.is_file():
            expected_sha = sha_file.read_text(encoding="utf-8").strip().split()[0]
            if expected_sha != actual_sha:
                raise ValueError(f"SHA-256 mismatch! expected={expected_sha} actual={actual_sha}")
            sha_verified = True

        plain_tar = decrypt_bytes(enc_file.read_bytes(), passphrase)
        enc_size = enc_file.stat().st_size
        tar_path = tmp_path / "restored.tar.gz"
        tar_path.write_bytes(plain_tar)
        restored_files = safe_extract_tar(tar_path, dest_dir)

    print(
        json.dumps(
            {
                "ok": True,
                "source": source_label,
                "dest": str(dest_dir),
                "encrypted_bytes": enc_size,
                "sha256": actual_sha,
                "sha256_verified": sha_verified,
                "restored_count": len(restored_files),
                "restored_total_bytes": sum(int(f["bytes"]) for f in restored_files),
                "restored_files": restored_files,
            },
            indent=2,
        )
    )
    return 0


def cmd_list_oci(args: argparse.Namespace) -> int:
    _, client, ns, _ = get_oci_client(args.oci_config)
    resp = client.list_objects(ns, args.bucket, prefix=args.oci_prefix or None, fields="name,size,timeCreated")
    objs = [
        {"name": o.name, "size": o.size, "time_created": str(o.time_created)}
        for o in (resp.data.objects or [])
    ]
    print(json.dumps({"ok": True, "bucket": args.bucket, "count": len(objs), "objects": objs}, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Nightlines AES-256-GCM 3-2-1 Backup & Restore")
    p.add_argument("--oci-config", default=os.environ.get("OCI_CONFIG_FILE", "~/.oci/config"))
    p.add_argument("--bucket", default="nightlines-backup")
    p.add_argument("--oci-prefix", default="oracle-amd")
    p.add_argument("--passphrase-file", default=None, help="Path to chmod 600 passphrase file")
    sub = p.add_subparsers(dest="cmd", required=True)

    bk = sub.add_parser("backup", help="Create encrypted backup and upload to OCI (+ optional remote SSH)")
    bk.add_argument("--local-dir", default="/var/backups/nightlines")
    bk.add_argument("--keep-local", type=int, default=7)
    bk.add_argument("--sources", nargs="*", default=None)
    bk.add_argument("--skip-oci", action="store_true")
    bk.add_argument("--remote-ssh", default=None, help="Optional user@host for Copy 3")
    bk.add_argument("--remote-dir", default="/var/backups/nightlines-offsite")

    rs = sub.add_parser("restore", help="Verify SHA-256, decrypt, and restore into a safe temporary directory")
    rs.add_argument("--from-oci", default=None, help="OCI object name to download and restore")
    rs.add_argument("--input", default=None, help="Local .tar.gz.enc path to restore")
    rs.add_argument("--dest", required=True, help="Temporary target directory (never live /etc or /opt)")

    sub.add_parser("list-oci", help="List encrypted backup objects in OCI bucket")
    return p


def main() -> int:
    args = build_parser().parse_args()
    if args.cmd == "backup":
        return cmd_backup(args)
    if args.cmd == "restore":
        return cmd_restore(args)
    if args.cmd == "list-oci":
        return cmd_list_oci(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
