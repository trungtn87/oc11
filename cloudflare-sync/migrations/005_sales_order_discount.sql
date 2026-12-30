-- Schema v21: Order-level discount / rounding (MISA CUKCUK style)
ALTER TABLE sales_orders ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales_orders ADD COLUMN discount_reason TEXT;
