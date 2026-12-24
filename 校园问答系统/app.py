"""
校园问答系统启动入口（支持 `python app.py` 或 `python -m src.server`）。
"""

import os
from src.server import app

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5050"))
    print(f"SmartQA Hub server starting on http://127.0.0.1:{port}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
