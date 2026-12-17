-- Regression fixture for Issue #86:
-- LuaLS narrows each declared local independently and cannot correlate sibling
-- multi-return values or treat math.type(v) ~= "integer" as a narrowing guard.
-- Pins current upstream LuaLS behavior until upstream narrowing lands.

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
local function UseMultiReturn(source_slot)
    local count, projection, err = Validate()
    if not count then
        return err
    end

    -- Sibling return value still triggers need-check-nil in LuaLS
    local first = projection[1]

    if math.type(source_slot) ~= "integer" then
        return "invalid slot"
    end

    -- math.type guard does not narrow source_slot in LuaLS
    local doubled = RequireSlot(source_slot)

    return tostring(first) .. tostring(count) .. tostring(doubled)
end

---@return integer? count, table<integer, integer>? projection, string? optional_note
local function ValidateWithOptional()
    return 1, { 42 }, nil
end

---@return string
local function UseUnguaranteedSibling()
    local count, projection, optional_note = ValidateWithOptional()
    if not count then
        return ""
    end
    ---@cast projection table<integer, integer>

    -- Genuine nil diagnostic: optional_note is not guaranteed non-nil even when count is present
    return tostring(projection[1]) .. optional_note:sub(1, 1)
end

UseMultiReturn(1)
UseUnguaranteedSibling()
