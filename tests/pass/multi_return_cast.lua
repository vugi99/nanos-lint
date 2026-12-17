-- Documented Issue #86 workaround: using ---@cast after multi-return validation
-- and math.type integer guards clears false-positive nil/type diagnostics.

---@return integer? count, table<integer, integer>? projection, string? err
local function Validate()
    return 1, { 42 }, nil
end

---@param slot integer
---@return integer
local function RequireSlot(slot)
    return slot + 1
end

---@param source_slot integer?
---@return string?
local function UseValidated(source_slot)
    local count, projection, err = Validate()
    if not count then
        return err
    end
    ---@cast projection table<integer, integer>

    if math.type(source_slot) ~= "integer" then
        return "invalid slot"
    end
    ---@cast source_slot integer

    local first = projection[1]
    local doubled = RequireSlot(source_slot)
    return tostring(first) .. tostring(count) .. tostring(doubled)
end

UseValidated(1)
