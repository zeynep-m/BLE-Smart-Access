
import os

from google import genai
from google.genai import types

from .functions import Function


class GeminiRouter:
    """Gemini ile güvenli fonksiyon seçimi."""

    def __init__(self, model="gemini-3.1-flash-lite"):
        api_key = os.getenv("GEMINI_API_KEY")

        if not api_key:
            raise ValueError("GEMINI_API_KEY bulunamadi.")

        self.client = genai.Client(
    api_key=api_key,
    http_options=types.HttpOptions(timeout=20000),
)
        self.model = model

    def route(
        self,
        question: str,
        functions: list[Function]
    ) -> tuple[str, dict] | None:

        if not functions:
            return None

        # Sadece kullanicinin yetkili oldugu fonksiyonlar
        declarations = []

        for fn in functions:
            properties = {}

            for param_name, param_type in fn.params.items():
                if param_type is int:
                    param_schema = types.Schema(type="INTEGER")
                elif param_type is str:
                    param_schema = types.Schema(type="STRING")
                else:
                    continue

                properties[param_name] = param_schema

            declarations.append(
                types.FunctionDeclaration(
                    name=fn.name,
                    description=fn.description,
                    parameters=types.Schema(
                        type="OBJECT",
                        properties=properties,
                    ),
                )
            )

        try:
            response = self.client.models.generate_content(
                model=self.model,
                contents=question,
                config=types.GenerateContentConfig(
                    system_instruction=(
                        "You are a function router for a BLE access "
                        "analytics system. Select exactly one available "
                        "function when the question can be answered by it. "
                        "Never invent function names or arguments. "
                        "Do not answer using fabricated data."
                    ),
                    tools=[
                        types.Tool(
                            function_declarations=declarations
                        )
                    ],
                    temperature=0,
                ),
            )

        except Exception as e:
            # Gecici hata ayiklama
            print("Gemini API error:", type(e).__name__, str(e))
            return None

        if not response.candidates:
            return None

        calls = response.function_calls or []

        if len(calls) != 1:
            return None

        call = calls[0]

        allowed_names = {fn.name for fn in functions}

        if call.name not in allowed_names:
            return None

        args = dict(call.args or {})

        return call.name, args
