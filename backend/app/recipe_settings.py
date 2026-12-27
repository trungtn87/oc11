from fastapi import APIRouter, Depends
from pydantic import BaseModel, StrictBool

from .database import connect
from .settings import load_settings
from .audited_settings import update_settings
from .sync_service import local_only

router = APIRouter(prefix="/api/settings", tags=["settings"], dependencies=[Depends(local_only)])


class RecipeSettings(BaseModel):
    allow_sale_without_recipe: StrictBool


@router.get("/recipes")
def get_recipe_settings() -> RecipeSettings:
    return RecipeSettings(allow_sale_without_recipe=load_settings()["allow_sale_without_recipe"] is True)


@router.put("/recipes")
def set_recipe_settings(form: RecipeSettings) -> RecipeSettings:
    update_settings("recipes", lambda settings: settings.update(form.model_dump()))
    return form


class MissingRecipeItem(BaseModel):
    menu_item_id: int
    menu_item_option_id: int | None
    name: str
    option_name: str | None
    unit: str
    sold_quantity: float


@router.get("/recipes/missing")
def missing_recipes() -> list[MissingRecipeItem]:
    # One row per sellable choice. A base ingredient covers all preparations.
    with connect() as db:
        rows = db.execute("""
            SELECT m.id AS menu_item_id, opt.id AS menu_item_option_id,
                   m.name, service.name AS option_name, unit.name AS unit,
                   COALESCE((
                       SELECT SUM(line.quantity)
                       FROM sales_order_items AS line
                       JOIN sales_orders AS sale ON sale.id = line.sales_order_id
                       WHERE line.menu_item_id = m.id AND line.menu_item_option_id IS opt.id
                         AND sale.status = 'PAID'
                   ), 0) AS sold_quantity
            FROM menu_items AS m
            JOIN units AS unit ON unit.id = m.sale_unit_id
            LEFT JOIN menu_item_options AS opt ON opt.menu_item_id = m.id AND opt.is_active = 1
            LEFT JOIN service_options AS service ON service.id = opt.service_option_id
            WHERE m.is_active = 1
              AND NOT EXISTS (SELECT 1 FROM menu_item_ingredients WHERE menu_item_id = m.id)
              AND NOT EXISTS (SELECT 1 FROM menu_item_components WHERE menu_item_option_id = opt.id)
            ORDER BY sold_quantity DESC, m.name COLLATE NOCASE, opt.display_order, opt.id
        """).fetchall()
    return [MissingRecipeItem(**row) for row in rows]
