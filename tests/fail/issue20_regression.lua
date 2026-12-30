-- Regression test for Issue #20:
-- SetEngineSetup was losing its annotations because of unescaped multiline table values.
-- Calling it with an invalid field type inside the settings table must trigger assign-type-mismatch.
local veh = VehicleWheeled(Vector(0, 0, 0), Rotator(0, 0, 0), "nanos-world::SM_Jeep")
veh:SetEngineSetup({
    max_torque = "wrong",
    max_rpm = 5700,
    idle_rpm = 1200,
    brake_effect = 0.05,
    rev_up_moi = 5,
    rev_down_rate = 600,
    torque_curve = {},
})

