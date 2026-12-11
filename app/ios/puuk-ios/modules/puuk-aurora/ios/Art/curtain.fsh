// Polar coordinates keep the pleats close at the foot and let them open out
// towards the crown. The bend travels outwards along the silk.
void main() {
  vec2 uv = vec2(v_tex_coord.x, 1.0-v_tex_coord.y);
  float phase = mod(u_time, 14.4)*(6.28318530718/14.4);
  vec2 p = vec2((uv.x-0.18)*0.76, 1.05-uv.y);
  float radius = length(p);
  float angle = atan(p.x,p.y);
  float open = 0.81 + 0.14*sin(phase-1.6*radius);
  float bend = 0.17 + 0.40*sin(4.6*radius-0.6+0.38*sin(phase))
             + 0.17*sin(8.7*radius-phase) + 0.13*sin(phase-2.7*radius);
  float sector = (angle-bend)/open;
  float envelope = exp(-1.85*sector*sector);
  float folds = 11.5*sector + 1.15*sin(3.1*sector+0.85*radius-0.45*sin(phase));
  float face = 0.5+0.5*cos(folds);
  float filament = 0.5+0.5*cos(84.0*sector+2.7*sin(folds)-0.6*sin(phase));
  // Each fold reaches a different height. Its bright lip curls away into haze.
  float tip = 0.64 + 0.17*sin(3.2*sector+0.34*sin(phase))
                   + 0.09*cos(folds) + 0.065*sin(phase-3.0*sector);
  float belowTip = tip-radius;
  float veil = smoothstep(-0.035,0.12,belowTip);
  float sweep = 0.63+0.37*cos(4.3*sector+3.1*radius-phase);
  float foot = smoothstep(0.06,0.40,radius);
  float thread = face*face*face*(0.62+0.38*filament);
  float lip = exp(-abs(belowTip)/0.017);
  float halo = exp(-abs(belowTip)/0.11);
  vec3 light = envelope*foot*(
       veil*(vec3(0.56,0.085,0.050) + vec3(2.15,0.90,0.29)*thread*sweep)
     + lip*(0.14+0.65*face)*vec3(1.30,0.75,0.35)
     + halo*(0.23+0.55*sweep)*vec3(1.24,0.40,0.11));
  gl_FragColor = vec4(1.0-exp(-1.35*light),1.0);
}
