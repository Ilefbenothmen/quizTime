"""Génère le code Python (quiz_pb2.py et quiz_pb2_grpc.py) à partir du contrat partagé ../proto/quiz.proto.

À relancer chaque fois que quiz.proto change :   python generate_stubs.py
"""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROTO_DIR = ROOT.parent / "proto"
OUT_DIR = ROOT / "generated"


def main():
    OUT_DIR.mkdir(exist_ok=True)
    subprocess.check_call([
        sys.executable, "-m", "grpc_tools.protoc",
        f"-I{PROTO_DIR}",
        f"--python_out={OUT_DIR}",
        f"--grpc_python_out={OUT_DIR}",
        str(PROTO_DIR / "quiz.proto"),
    ])
    print(f"Stubs générés dans {OUT_DIR}")


if __name__ == "__main__":
    main()
